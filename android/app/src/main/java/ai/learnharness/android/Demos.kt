package ai.learnharness.android

import android.app.ActivityManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Process
import android.os.RemoteException
import java.io.File
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

/** Runs demos in DemoService, one at a time. Call it from a background thread. */
internal class Demos(private val context: Context) {
	private sealed interface Answer
	private data object Done : Answer
	/** The demo ran, but its page never came back. The result is written. */
	private data object Stuck : Answer
	private data class Failed(val reason: String) : Answer

	/** Runs `file` and writes what happened to `file`.json. */
	@Synchronized
	fun run(file: File, settleMs: Long, probe: String?) {
		val answers = ArrayBlockingQueue<Answer>(4)
		val inbox = Messenger(Handler(Looper.getMainLooper()) { message ->
			answers.offer(
				when (message.what) {
					DemoService.DONE -> Done
					DemoService.STUCK -> Stuck
					else -> Failed(message.data.getString("reason") ?: "The demo could not be run")
				}
			)
			true
		})
		val connection = object : ServiceConnection {
			private var attempts = 0

			// Android starts the service again if its process dies, and then
			// calls this again. One process may still be on its way out after a
			// stuck demo, so a second attempt is normal.
			override fun onServiceConnected(name: ComponentName, service: IBinder) {
				if (++attempts > 2) {
					answers.offer(Failed("The demo's process ended"))
					return
				}
				val message = Message.obtain(null, DemoService.RUN)
				message.replyTo = inbox
				message.data = Bundle().apply {
					putString("file", file.path)
					putLong("settleMs", settleMs)
					putString("probe", probe)
				}
				try { Messenger(service).send(message) } catch (ended: RemoteException) { /* called again */ }
			}

			override fun onServiceDisconnected(name: ComponentName) {}
		}
		check(context.bindService(Intent(context, DemoService::class.java), connection, Context.BIND_AUTO_CREATE)) { "The demo service is missing" }
		val answer = try {
			answers.poll(settleMs + 60_000, TimeUnit.MILLISECONDS)
		} finally {
			context.unbindService(connection)
		}
		if (answer != Done) endProcess()
		when (answer) {
			null -> error("The demo did not finish in time")
			is Failed -> error(answer.reason)
			else -> {}
		}
	}

	/** A page in an endless loop does not stop on its own. */
	private fun endProcess() {
		val name = "${context.packageName}:demo"
		context.getSystemService(ActivityManager::class.java).runningAppProcesses
			?.filter { it.processName == name }
			?.forEach { Process.killProcess(it.pid) }
	}
}
