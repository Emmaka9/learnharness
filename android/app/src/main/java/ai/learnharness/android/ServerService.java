package ai.learnharness.android;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Map;
import java.util.TimeZone;

/**
 * Runs the LearnHarness server as a Node.js process on this phone. A foreground
 * service, so a lesson that is being written continues when the screen is off.
 */
public class ServerService extends Service {
	static final String TAG = "LearnHarness";
	private static final String ACTION_STOP = "ai.learnharness.android.STOP";
	private static final String CHANNEL = "server";

	enum Phase { STOPPED, UNPACKING, STARTING, READY, FAILED }

	interface Listener { void onServerChanged(); }

	// The activity and this service share one process, so plain fields suffice.
	// All of them are read and written on the main thread only.
	static Phase phase = Phase.STOPPED;
	static String origin;
	static String secret;
	static String error;
	static Listener listener;

	private static final Handler MAIN = new Handler(Looper.getMainLooper());
	private Process node;
	/** Counts starts and stops, so a late callback of an earlier run is ignored. */
	private int current;

	static void start(Context context) {
		context.startForegroundService(new Intent(context, ServerService.class));
	}

	@Override
	public int onStartCommand(Intent intent, int flags, int startId) {
		showNotification();
		if (intent != null && ACTION_STOP.equals(intent.getAction())) {
			shutDown();
			return START_NOT_STICKY;
		}
		if (phase == Phase.STOPPED || phase == Phase.FAILED) {
			set(Phase.STARTING, null);
			int id = ++current;
			new Thread(() -> run(id), "server").start();
		}
		return START_NOT_STICKY;
	}

	/** Swiping the app away ends it, as people expect. */
	@Override
	public void onTaskRemoved(Intent rootIntent) {
		shutDown();
	}

	@Override
	public void onDestroy() {
		// After a failure there is nothing to stop, and its message must stay up.
		if (phase != Phase.FAILED) shutDown();
		super.onDestroy();
	}

	@Override
	public IBinder onBind(Intent intent) {
		return null;
	}

	private void shutDown() {
		current++;
		if (node != null) node.destroy();
		node = null;
		stopForeground(STOP_FOREGROUND_REMOVE);
		stopSelf();
		set(Phase.STOPPED, null);
	}

	private static void set(Phase next, String message) {
		phase = next;
		error = message;
		if (listener != null) listener.onServerChanged();
	}

	private void run(int id) {
		ArrayDeque<String> tail = new ArrayDeque<>();
		try {
			if (!Payload.isReady(this)) {
				MAIN.post(() -> { if (id == current) set(Phase.UNPACKING, null); });
				Payload.unpack(this);
				MAIN.post(() -> { if (id == current) set(Phase.STARTING, null); });
			}
			int port = choosePort();
			String token = randomHex();
			Process process = launch(port, token);
			MAIN.post(() -> {
				if (id == current) node = process;
				else process.destroy();
			});
			try (BufferedReader output = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
				for (String line; (line = output.readLine()) != null; ) {
					if (line.equals("LH_ANDROID_READY")) {
						MAIN.post(() -> {
							if (id != current) return;
							origin = "http://127.0.0.1:" + port;
							secret = token;
							set(Phase.READY, null);
						});
						continue;
					}
					Log.i(TAG, line);
					tail.add(line);
					if (tail.size() > 30) tail.remove();
				}
			} catch (IOException closed) {
				// destroy() closes the pipe; the exit code below decides.
			}
			int code = process.waitFor();
			fail(id, "The server stopped (code " + code + ").\n\n" + String.join("\n", tail));
		} catch (Exception problem) {
			Log.e(TAG, "Server failed", problem);
			fail(id, problem + "\n\n" + String.join("\n", tail));
		}
	}

	private void fail(int id, String message) {
		MAIN.post(() -> {
			if (id != current) return;
			node = null;
			set(Phase.FAILED, message);
			stopForeground(STOP_FOREGROUND_REMOVE);
			stopSelf();
		});
	}

	private Process launch(int port, String token) throws IOException {
		File server = Payload.directory(this);
		File files = getFilesDir();
		File home = new File(files, "home");
		File cache = new File(getCacheDir(), "node");
		home.mkdirs();
		cache.mkdirs();
		String executable = new File(getApplicationInfo().nativeLibraryDir, "liblhnode.so").getPath();
		ProcessBuilder builder = new ProcessBuilder(executable, new File(server, "boot.cjs").getPath());
		builder.directory(server);
		builder.redirectErrorStream(true);
		Map<String, String> env = builder.environment();
		env.put("NODE_ENV", "production");
		env.put("PORT", String.valueOf(port));
		env.put("HOSTNAME", "127.0.0.1");
		env.put("LH_DATA_DIR", new File(files, "data").getPath());
		env.put("LH_AUTH_FILE", new File(getNoBackupFilesDir(), "auth/auth.json").getPath());
		env.put("LH_ACCESS_COOKIE_SECRET", token);
		env.put("HOME", home.getPath());
		env.put("TMPDIR", getCacheDir().getPath());
		env.put("TZ", TimeZone.getDefault().getID());
		env.put("NODE_COMPILE_CACHE", cache.getPath());
		new File(getNoBackupFilesDir(), "auth").mkdirs();
		return builder.start();
	}

	/**
	 * Keep one port across launches: the page's saved preferences belong to its
	 * address. Move only if another app holds it.
	 */
	private int choosePort() throws IOException {
		SharedPreferences preferences = getSharedPreferences("server", MODE_PRIVATE);
		int saved = preferences.getInt("port", 47831);
		InetAddress loopback = InetAddress.getByName("127.0.0.1");
		try (ServerSocket probe = new ServerSocket()) {
			probe.setReuseAddress(true);
			probe.bind(new java.net.InetSocketAddress(loopback, saved));
			return saved;
		} catch (IOException taken) {
			try (ServerSocket free = new ServerSocket(0, 1, loopback)) {
				preferences.edit().putInt("port", free.getLocalPort()).apply();
				return free.getLocalPort();
			}
		}
	}

	private static String randomHex() {
		byte[] bytes = new byte[32];
		new SecureRandom().nextBytes(bytes);
		StringBuilder hex = new StringBuilder();
		for (byte value : bytes) hex.append(String.format("%02x", value));
		return hex.toString();
	}

	private void showNotification() {
		NotificationManager manager = getSystemService(NotificationManager.class);
		manager.createNotificationChannel(new NotificationChannel(CHANNEL, getString(R.string.channel), NotificationManager.IMPORTANCE_LOW));
		PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
		PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, ServerService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
		Notification notification = new Notification.Builder(this, CHANNEL)
			.setSmallIcon(R.drawable.ic_notification)
			.setContentTitle(getString(R.string.running))
			.setContentIntent(open)
			.addAction(new Notification.Action.Builder(null, getString(R.string.stop), stop).build())
			.setOngoing(true)
			.build();
		if (Build.VERSION.SDK_INT >= 34) startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
		else startForeground(1, notification);
	}
}
