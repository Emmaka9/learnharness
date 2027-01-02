package ai.learnharness.android

import android.annotation.SuppressLint
import android.app.Presentation
import android.app.Service
import android.content.Intent
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.RemoteException
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayInputStream
import java.io.File

/**
 * Tries out a demo before the learner gets it: loads the document in a WebView
 * that nobody sees and records what goes wrong. It is the phone's counterpart
 * of runDemoOnPage in src/agent/subagents/headless.ts.
 *
 * The document is written by a model, so it is not trusted. This service has a
 * process of its own, with WebView storage apart from the app's page, and the
 * document gets an opaque origin and no files.
 */
class DemoService : Service() {
	companion object {
		const val RUN = 1
		const val DONE = 2
		const val STUCK = 3
		const val FAILED = 4
		private const val LOAD_MS = 30_000L
		private const val ANSWER_MS = 10_000L
		private val SCHEMES = setOf("http", "https", "data", "blob", "about")
		private var separated = false
	}

	private val main = Handler(Looper.getMainLooper())
	private var job: Job? = null

	override fun onCreate() {
		super.onCreate()
		// Once per process, and before its first WebView.
		if (!separated && Build.VERSION.SDK_INT >= 28) WebView.setDataDirectorySuffix("demo")
		separated = true
	}

	override fun onBind(intent: Intent): IBinder = Messenger(Handler(Looper.getMainLooper()) { message ->
		if (message.what == RUN) start(message.data, message.replyTo)
		true
	}).binder

	override fun onDestroy() {
		job?.close()
		super.onDestroy()
	}

	private fun start(request: Bundle, replyTo: Messenger) {
		job?.close()
		try {
			job = Job(File(request.getString("file")!!), request.getLong("settleMs"), request.getString("probe"), replyTo)
		} catch (problem: Exception) {
			reply(replyTo, FAILED, problem.toString())
		}
	}

	private fun reply(to: Messenger, what: Int, reason: String? = null) {
		val message = Message.obtain(null, what)
		if (reason != null) message.data = Bundle().apply { putString("reason", reason) }
		try { to.send(message) } catch (gone: RemoteException) { /* nobody waits for it any more */ }
	}

	@SuppressLint("SetJavaScriptEnabled")
	private inner class Job(private val file: File, private val settleMs: Long, private val probe: String?, private val replyTo: Messenger) {
		private val consoleErrors = JSONArray()
		private val pageErrors = JSONArray()
		private val failedRequests = JSONArray()
		private val result = JSONObject()
		private var loaded = false
		private var closed = false

		// Animations and timers run as they do in front of the learner only in a
		// view that is on a screen. This one is a phone-sized screen in memory.
		private val frames = ImageReader.newInstance(824, 1600, PixelFormat.RGBA_8888, 2)
		private val screen: VirtualDisplay
		private val window: Presentation
		private val web: WebView

		init {
			frames.setOnImageAvailableListener({ it.acquireLatestImage()?.close() }, main)
			screen = getSystemService(DisplayManager::class.java).createVirtualDisplay("demo", 824, 1600, 320, frames.surface, 0)
			window = Presentation(this@DemoService, screen.display)
			if (Build.VERSION.SDK_INT >= 30) window.window!!.setType(WindowManager.LayoutParams.TYPE_PRIVATE_PRESENTATION)
			web = WebView(window.context)
			web.settings.apply {
				javaScriptEnabled = true
				domStorageEnabled = true
				allowFileAccess = false
				allowContentAccess = false
				mediaPlaybackRequiresUserGesture = false
				useWideViewPort = true
			}
			web.webViewClient = Client()
			web.webChromeClient = Chrome()
			window.setContentView(web)
			window.show()
			after(LOAD_MS) {
				if (!loaded) {
					pageErrors.put("The page did not finish loading within ${LOAD_MS / 1000} seconds")
					finish(STUCK)
				}
			}
			web.loadDataWithBaseURL("about:blank", file.readText(), "text/html", "utf-8", null)
		}

		private fun after(ms: Long, action: () -> Unit) {
			main.postDelayed({ if (!closed) action() }, ms)
		}

		private fun onLoaded() {
			if (loaded) return
			loaded = true
			after(settleMs) {
				// Also without a probe: a page in an endless loop never answers.
				after(ANSWER_MS) {
					pageErrors.put("The page stopped responding")
					finish(STUCK)
				}
				// The probe may give a promise, which this call cannot wait for.
				val source = JSONObject.quote(probe ?: "undefined")
				web.evaluateJavascript(
					"globalThis.__lhProbe = undefined; (async () => (0, eval)($source))().then(" +
						"value => JSON.stringify({ value }), error => JSON.stringify({ error: String(error?.message ?? error) })" +
						").catch(error => JSON.stringify({ error: String(error) })).then(answer => { globalThis.__lhProbe = answer; }); 0",
				) { poll() }
			}
		}

		private fun poll() {
			if (closed) return
			web.evaluateJavascript("globalThis.__lhProbe") { answer ->
				if (closed) return@evaluateJavascript
				val text = JSONTokener(answer ?: "null").nextValue() as? String
				if (text == null) {
					after(50) { poll() }
					return@evaluateJavascript
				}
				if (probe != null) {
					val outcome = JSONObject(text)
					if (outcome.has("error")) pageErrors.put("probe failed: ${outcome.getString("error")}")
					else if (outcome.has("value")) result.put("probeResult", outcome.get("value"))
				}
				finish(DONE)
			}
		}

		private fun finish(what: Int) {
			if (closed) return
			result.put("consoleErrors", consoleErrors)
				.put("pageErrors", pageErrors)
				.put("failedRequests", failedRequests)
				.put("ok", consoleErrors.length() + pageErrors.length() + failedRequests.length() == 0)
			try {
				File("${file.path}.json").writeText(result.toString())
				reply(replyTo, what)
			} catch (problem: Exception) {
				reply(replyTo, FAILED, problem.toString())
			}
			close()
		}

		fun close() {
			if (closed) return
			closed = true
			job = null
			// Later, because a WebView must not be destroyed inside its own callback.
			main.post {
				window.dismiss()
				web.destroy()
				screen.release()
				frames.close()
			}
		}

		private inner class Client : WebViewClient() {
			override fun onPageFinished(view: WebView, url: String?) = onLoaded()

			override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = request.url.scheme !in SCHEMES

			override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
				if (request.url.scheme in SCHEMES) return null
				return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
			}

			override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
				if (!closed) failedRequests.put("${request.url} (${error.description})")
			}

			override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
				pageErrors.put(if (detail.didCrash()) "The page crashed" else "The page used too much memory")
				finish(STUCK)
				return true
			}
		}

		private inner class Chrome : WebChromeClient() {
			override fun onConsoleMessage(message: ConsoleMessage): Boolean {
				if (closed || message.messageLevel() != ConsoleMessage.MessageLevel.ERROR) return true
				val text = message.message()
				if (text.startsWith("Uncaught ")) pageErrors.put(text.removePrefix("Uncaught "))
				else consoleErrors.put(text)
				return true
			}

			// Nobody is there to answer a dialog.
			override fun onJsAlert(view: WebView, url: String, message: String, answer: JsResult): Boolean {
				answer.cancel()
				return true
			}
			override fun onJsConfirm(view: WebView, url: String, message: String, answer: JsResult): Boolean {
				answer.cancel()
				return true
			}
			override fun onJsPrompt(view: WebView, url: String, message: String, initial: String?, answer: JsPromptResult): Boolean {
				answer.cancel()
				return true
			}
		}
	}
}
