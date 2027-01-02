package ai.learnharness.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.system.Os
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.security.SecureRandom
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Runs the LearnHarness server as a Node.js process on this phone, and starts
 * it again if it dies. A foreground service, so a lesson that is being written
 * continues when the screen is off.
 */
class ServerService : Service() {
	enum class Phase { STOPPED, UNPACKING, STARTING, RESTARTING, READY, FAILED }

	fun interface Listener {
		fun onServerChanged()
	}

	companion object {
		const val TAG = "LearnHarness"
		private const val ACTION_STOP = "ai.learnharness.android.STOP"
		private const val ACTION_RESTORE = "ai.learnharness.android.RESTORE"
		private const val CHANNEL = "server"
		/** Give up after this many crashes within CRASH_WINDOW_MS. */
		private const val MAX_CRASHES = 4
		private const val CRASH_WINDOW_MS = 5 * 60_000L

		// The activity and this service share one process, so plain fields suffice.
		// All of them are read and written on the main thread only.
		@JvmField var phase = Phase.STOPPED
		@JvmField var origin: String? = null
		@JvmField var secret: String? = null
		@JvmField var error: String? = null
		@JvmField var listener: Listener? = null
		/** A reply, helper job or note extraction is running. */
		@JvmField var busy = false

		private val main = Handler(Looper.getMainLooper())

		@JvmStatic
		fun start(context: Context) {
			context.startForegroundService(Intent(context, ServerService::class.java))
		}

		/** Start again with the records that Records.stage() prepared. */
		@JvmStatic
		fun restore(context: Context) {
			context.startForegroundService(Intent(context, ServerService::class.java).setAction(ACTION_RESTORE))
		}
	}

	private var node: Process? = null
	/** Counts starts and stops, so a late callback of an earlier run is ignored. */
	@Volatile private var current = 0
	private var closing = false
	private val calls = Executors.newCachedThreadPool()
	private val demos by lazy { Demos(this) }
	private val awake by lazy {
		getSystemService(PowerManager::class.java)
			.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LearnHarness:work").apply { setReferenceCounted(false) }
	}

	override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
		showNotification()
		closing = false
		when {
			intent?.action == ACTION_STOP -> shutDown()
			intent?.action == ACTION_RESTORE -> begin(restore = true)
			phase == Phase.STOPPED || phase == Phase.FAILED -> begin(restore = false)
		}
		return START_NOT_STICKY
	}

	private fun begin(restore: Boolean) {
		val previous = node
		node = null
		previous?.destroy()
		set(Phase.STARTING)
		val id = ++current
		Thread({
			if (previous?.waitFor(5, TimeUnit.SECONDS) == false) previous.destroyForcibly().waitFor()
			run(id, restore)
		}, "server").start()
	}

	/** Swiping the app away ends it, as people expect, but not in the middle of a reply. */
	override fun onTaskRemoved(rootIntent: Intent?) {
		if (busy) closing = true else shutDown()
	}

	override fun onDestroy() {
		// After a failure there is nothing to stop, and its message must stay up.
		if (phase != Phase.FAILED) shutDown()
		calls.shutdownNow()
		super.onDestroy()
	}

	override fun onBind(intent: Intent?): IBinder? = null

	private fun shutDown() {
		current++
		node?.destroy()
		node = null
		setBusy(false)
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
		set(Phase.STOPPED)
	}

	private fun set(next: Phase, message: String? = null) {
		phase = next
		error = message
		listener?.onServerChanged()
	}

	/** Run on the main thread, unless this start has been replaced or stopped. */
	private fun post(id: Int, action: () -> Unit) {
		main.post { if (id == current) action() }
	}

	private fun run(id: Int, restore: Boolean) {
		var log = ""
		try {
			Records.settle(this, restore)
			// The restored records are older than what was synced, which must not read as
			// "deleted here". Without these notes the next sync joins the two.
			if (restore) File(noBackupFilesDir, "auth/folder-sync/state.json").delete()
			if (!Payload.isReady(this)) {
				post(id) { set(Phase.UNPACKING) }
				Payload.unpack(this)
				post(id) { set(Phase.STARTING) }
			}
			linkPrograms()
			val key = Vault.key(this)
			// The address and secret stay the same while the server restarts, so
			// the open page reconnects by itself and keeps what is typed in it.
			val port = choosePort()
			val token = randomHex()
			val crashes = ArrayDeque<Long>()
			var started = false
			while (id == current) {
				val outcome = serve(id, port, token, key)
				log = outcome.log
				started = started || outcome.started
				if (id != current) return
				val now = SystemClock.elapsedRealtime()
				crashes.addLast(now)
				while (now - crashes.first() > CRASH_WINDOW_MS) crashes.removeFirst()
				if (!started || crashes.size >= MAX_CRASHES) return fail(id, log)
				Log.w(TAG, "The server ended; starting it again")
				post(id) {
					setBusy(false)
					set(Phase.RESTARTING)
				}
				Thread.sleep(1000L * crashes.size)
			}
		} catch (problem: Exception) {
			Log.e(TAG, "Server failed", problem)
			fail(id, "$problem\n\n$log")
		}
	}

	private class Outcome(val started: Boolean, val log: String)

	/** One life of the server process: returns when it has ended. */
	private fun serve(id: Int, port: Int, token: String, key: ByteArray): Outcome {
		val mark = randomHex()
		val process = launch(port, token)
		post(id) { node = process }
		if (id != current) process.destroy()
		val input = process.outputStream.bufferedWriter()
		fun send(message: JSONObject) {
			try {
				synchronized(input) {
					input.write(message.toString())
					input.write("\n")
					input.flush()
				}
			} catch (ended: IOException) {
				Log.w(TAG, "The server is gone: ${ended.message}")
			}
		}
		send(JSONObject().put("key", Base64.encodeToString(key, Base64.NO_WRAP)).put("mark", mark))

		var started = false
		val tail = ArrayDeque<String>()
		try {
			process.inputStream.bufferedReader().forEachLine { line ->
				when {
					line == "LH_ANDROID_READY" -> {
						started = true
						post(id) {
							origin = "http://127.0.0.1:$port"
							secret = token
							set(Phase.READY)
						}
					}
					line.startsWith("$mark ") -> calls.execute {
						val call = JSONObject(line.substring(mark.length + 1))
						val reply = JSONObject().put("id", call.getInt("id"))
						try {
							reply.put("result", answer(id, call.getString("method"), call.getJSONObject("params")))
						} catch (problem: Exception) {
							Log.w(TAG, "Call from the server failed", problem)
							reply.put("error", problem.message ?: problem.toString())
						}
						send(reply)
					}
					else -> {
						Log.i(TAG, line)
						tail.addLast(line)
						if (tail.size > 30) tail.removeFirst()
					}
				}
			}
		} catch (closed: IOException) {
			// destroy() closes the pipe; the exit code below decides.
		}
		val code = process.waitFor()
		return Outcome(started, "The server stopped (code $code).\n\n${tail.joinToString("\n")}")
	}

	/** What the server may ask of the app (android/server/shell.cjs). Only "folder" has more to say than `true`. */
	private fun answer(id: Int, method: String, params: JSONObject): Any {
		when (method) {
			"busy" -> post(id) {
				setBusy(params.getBoolean("on"))
				if (closing && !busy) shutDown()
			}
			"demo.run" -> demos.run(
				File(params.getString("file")),
				params.getLong("settleMs"),
				if (params.has("probe")) params.getString("probe") else null,
			)
			"folder" -> return SyncFolder.answer(this, params)
			else -> throw IllegalArgumentException("Unknown call: $method")
		}
		return true
	}

	/** Without this the phone may sleep while it waits for the model. The server renews it. */
	private fun setBusy(on: Boolean) {
		busy = on
		if (on) awake.acquire(10 * 60_000L)
		else if (awake.isHeld) awake.release()
	}

	private fun fail(id: Int, message: String) = post(id) {
		node = null
		setBusy(false)
		set(Phase.FAILED, message)
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
	}

	private val programs get() = File(filesDir, "bin")
	private val executable get() = File(applicationInfo.nativeLibraryDir, "liblhnode.so").path

	/** Programs for coding exercises. An update moves the library folder, so link at each start. */
	private fun linkPrograms() {
		programs.mkdirs()
		for (name in listOf("node", "python3", "python")) {
			val link = File(programs, name)
			link.delete()
			Os.symlink(executable, link.path)
		}
	}

	private fun launch(port: Int, token: String): Process {
		val server = Payload.directory(this)
		val home = File(filesDir, "home").apply { mkdirs() }
		val compiled = File(cacheDir, "node").apply { mkdirs() }
		val auth = File(noBackupFilesDir, "auth").apply { mkdirs() }
		val builder = ProcessBuilder(executable, File(server, "boot.cjs").path)
			.directory(server)
			.redirectErrorStream(true)
		builder.environment().putAll(
			mapOf(
				"NODE_ENV" to "production",
				"PORT" to port.toString(),
				"HOSTNAME" to "127.0.0.1",
				"LH_DATA_DIR" to File(filesDir, "data").path,
				"LH_AUTH_FILE" to File(auth, "auth.json").path,
				"LH_ACCESS_COOKIE_SECRET" to token,
				"LH_DEVICE_NAME" to Build.MODEL,
				"LH_ANDROID_SERVER" to server.path,
				"HOME" to home.path,
				"PATH" to "${programs.path}:/system/bin",
				"TMPDIR" to cacheDir.path,
				"TZ" to TimeZone.getDefault().id,
				"NODE_COMPILE_CACHE" to compiled.path,
			)
		)
		return builder.start()
	}

	/**
	 * Keep one port across launches: the page's saved preferences belong to its
	 * address. Move only if another app holds it.
	 */
	private fun choosePort(): Int {
		val preferences = getSharedPreferences("server", MODE_PRIVATE)
		val saved = preferences.getInt("port", 47831)
		val loopback = InetAddress.getByName("127.0.0.1")
		try {
			ServerSocket().use { probe ->
				probe.reuseAddress = true
				probe.bind(InetSocketAddress(loopback, saved))
			}
			return saved
		} catch (taken: IOException) {
			ServerSocket(0, 1, loopback).use { free ->
				preferences.edit().putInt("port", free.localPort).apply()
				return free.localPort
			}
		}
	}

	private fun randomHex(): String {
		val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
		return bytes.joinToString("") { "%02x".format(it) }
	}

	private fun showNotification() {
		getSystemService(NotificationManager::class.java)
			.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.channel), NotificationManager.IMPORTANCE_LOW))
		val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
		val stop = PendingIntent.getService(this, 1, Intent(this, ServerService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
		val notification = Notification.Builder(this, CHANNEL)
			.setSmallIcon(R.drawable.ic_notification)
			.setContentTitle(getString(R.string.running))
			.setContentIntent(open)
			.addAction(Notification.Action.Builder(null, getString(R.string.stop), stop).build())
			.setOngoing(true)
			.build()
		if (Build.VERSION.SDK_INT >= 34) startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
		else startForeground(1, notification)
	}
}
