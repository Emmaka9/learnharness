package ai.learnharness.android;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;

/** Shows the LearnHarness page from the server running on this phone. */
public class MainActivity extends Activity implements ServerService.Listener {
	private static final int PICK_UPLOAD = 1;
	private static final int PICK_ATTACHMENT = 2;
	private static final int SAVE_FILE = 3;
	private static final int ASK_MICROPHONE = 4;
	private static final int PICK_FOLDER = 5;
	private static final int PICK_EXPORT = 6;
	private static final int PICK_SYNC_FOLDER = 7;

	/** Asks the page what Back should do: close a dialog, close a panel, or neither. */
	private static final String BACK =
		"(() => { if (document.querySelector('[role=dialog],[role=menu]')) return 'escape';"
		+ " return window.dispatchEvent(new Event('lh:android-back', { cancelable: true })) ? 'none' : 'handled'; })()";

	private interface Source { void writeTo(OutputStream out) throws IOException; }

	private FrameLayout root;
	private WebView web;
	private String shownOrigin;
	private String shownSecret;
	private ValueCallback<Uri[]> upload;
	private Source saving;
	private PermissionRequest microphone;
	/** Where the person was, for when the page has to be made again. */
	private String place = "/";
	private View notice;

	@Override
	protected void onCreate(Bundle state) {
		super.onCreate(state);
		if (state != null) place = state.getString("place", "/");
		if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true);
		root = new FrameLayout(this);
		setContentView(root);
		fitSystemBars();
		ServerService.listener = this;
		if (ServerService.phase == ServerService.Phase.STOPPED) ServerService.start(this);
		onServerChanged();
	}

	@Override
	protected void onStart() {
		super.onStart();
		// The Stop button in the notification leaves this screen in the background.
		if (ServerService.phase == ServerService.Phase.STOPPED) ServerService.start(this);
	}

	@Override
	protected void onSaveInstanceState(Bundle state) {
		super.onSaveInstanceState(state);
		remember();
		state.putString("place", place);
	}

	@Override
	protected void onDestroy() {
		if (ServerService.listener == this) ServerService.listener = null;
		if (web != null) web.destroy();
		super.onDestroy();
	}

	// ── Server state ─────────────────────────────────────────────────────

	@Override
	public void onServerChanged() {
		if (notice != null) root.removeView(notice);
		notice = null;
		switch (ServerService.phase) {
			case READY: showPage(); break;
			case RESTARTING:
				// The page reconnects by itself. Keep it, with what is typed in it.
				if (web != null) showNotice(R.string.restarting);
				else showProgress(R.string.restarting);
				break;
			case UNPACKING: showProgress(R.string.unpacking); break;
			case STARTING: showProgress(R.string.starting); break;
			case STOPPED: showProblem(R.string.stopped, null); break;
			case FAILED: showProblem(R.string.failed, ServerService.error); break;
		}
	}

	/** The page needs a WebView from 2023 or newer. Android updates it like an app. */
	private static boolean webViewTooOld() {
		PackageInfo info = WebView.getCurrentWebViewPackage();
		if (info == null) return false;
		try {
			return Integer.parseInt(info.versionName.split("\\.")[0]) < 111;
		} catch (NumberFormatException other) {
			return false;
		}
	}

	private void showPage() {
		if (webViewTooOld()) {
			showProblem(R.string.old_webview, null);
			return;
		}
		String origin = ServerService.origin;
		String secret = ServerService.secret;
		if (web != null && origin.equals(shownOrigin) && secret.equals(shownSecret)) return;
		clear();
		shownOrigin = origin;
		shownSecret = secret;
		web = createWebView();
		root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
		// Without it, Android uses up the first typed letters to find this view.
		web.requestFocus();
		WebView page = web;
		CookieManager.getInstance().setCookie(origin, "lh-access=" + secret + "; Path=/; HttpOnly; SameSite=Strict",
			done -> { if (web == page) page.loadUrl(origin + place); });
	}

	private void remember() {
		String url = web == null ? null : web.getUrl();
		if (url != null && url.startsWith(shownOrigin + "/")) place = url.substring(shownOrigin.length());
	}

	private void showNotice(int message) {
		TextView view = text(getString(message));
		view.setBackgroundColor(getColor(R.color.background));
		notice = view;
		root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP));
	}

	private void clear() {
		remember();
		root.removeAllViews();
		if (web != null) web.destroy();
		web = null;
		shownOrigin = null;
		shownSecret = null;
	}

	private void showProgress(int message) {
		LinearLayout column = showColumn();
		column.addView(new ProgressBar(this));
		column.addView(text(getString(message)));
	}

	private void showProblem(int message, String details) {
		LinearLayout column = showColumn();
		column.addView(text(getString(message)));
		if (details != null) {
			TextView view = text(details);
			view.setTextSize(12);
			view.setMaxLines(16);
			column.addView(view);
			Button copy = new Button(this);
			copy.setText(R.string.copy);
			copy.setOnClickListener(v -> getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("LearnHarness", details)));
			column.addView(copy);
		}
		Button retry = new Button(this);
		retry.setText(R.string.retry);
		retry.setOnClickListener(v -> ServerService.start(this));
		column.addView(retry);
	}

	private LinearLayout showColumn() {
		clear();
		LinearLayout column = new LinearLayout(this);
		column.setOrientation(LinearLayout.VERTICAL);
		column.setGravity(Gravity.CENTER);
		int space = Math.round(24 * getResources().getDisplayMetrics().density);
		column.setPadding(space, space, space, space);
		root.addView(column);
		return column;
	}

	private TextView text(String value) {
		TextView view = new TextView(this);
		view.setText(value);
		view.setTextSize(16);
		view.setGravity(Gravity.CENTER);
		int space = Math.round(12 * getResources().getDisplayMetrics().density);
		view.setPadding(0, space, 0, space);
		return view;
	}

	// ── The page ─────────────────────────────────────────────────────────

	@SuppressLint("SetJavaScriptEnabled")
	private WebView createWebView() {
		WebView view = new WebView(this);
		view.setBackgroundColor(getColor(R.color.background));
		WebSettings settings = view.getSettings();
		settings.setJavaScriptEnabled(true);
		settings.setDomStorageEnabled(true);
		settings.setAllowFileAccess(false);
		settings.setAllowContentAccess(false);
		settings.setSupportMultipleWindows(true);
		settings.setMediaPlaybackRequiresUserGesture(false);
		// The layout is made for phones; Android's font scaling still applies.
		settings.setUseWideViewPort(true);
		view.addJavascriptInterface(new Bridge(), "LHAndroid");
		view.setWebViewClient(new WebViewClient() {
			@Override
			public boolean shouldOverrideUrlLoading(WebView from, WebResourceRequest request) {
				if (!request.isForMainFrame() || isOwn(request.getUrl())) return false;
				openOutside(request.getUrl());
				return true;
			}

			@Override
			public boolean onRenderProcessGone(WebView from, RenderProcessGoneDetail detail) {
				Log.w(ServerService.TAG, "Page process ended, reloading");
				clear();
				onServerChanged();
				return true;
			}
		});
		view.setWebChromeClient(new Chrome());
		view.setDownloadListener((url, agent, disposition, type, length) -> {
			Uri uri = Uri.parse(url);
			if (!isOwn(uri)) {
				openOutside(uri);
				return;
			}
			save(URLUtil.guessFileName(url, disposition, type), type, out -> {
				try (InputStream in = openOwn(url)) { copy(in, out); }
			});
		});
		return view;
	}

	private boolean isOwn(Uri uri) {
		return shownOrigin != null && shownOrigin.equals(uri.getScheme() + "://" + uri.getAuthority());
	}

	/** Web and mail links go to the phone's own apps. Every other scheme is dropped. */
	private void openOutside(Uri uri) {
		String scheme = uri.getScheme();
		if (!"https".equals(scheme) && !"http".equals(scheme) && !"mailto".equals(scheme)) return;
		try {
			startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
		} catch (ActivityNotFoundException none) {
			toast(R.string.no_browser);
		}
	}

	private class Chrome extends WebChromeClient {
		/**
		 * New windows are links to the outside or a sign-in. A sign-in window
		 * first asks our server for the provider's address, so give it a hidden
		 * page and hand over the first address that is not ours.
		 */
		@Override
		public boolean onCreateWindow(WebView from, boolean dialog, boolean gesture, Message result) {
			if (!gesture) return false;
			WebView window = new WebView(MainActivity.this);
			window.getSettings().setJavaScriptEnabled(true);
			window.setWebViewClient(new WebViewClient() {
				@Override
				public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
					if (isOwn(request.getUrl())) return false;
					openOutside(request.getUrl());
					view.post(view::destroy);
					return true;
				}
			});
			((WebView.WebViewTransport) result.obj).setWebView(window);
			result.sendToTarget();
			return true;
		}

		@Override
		public boolean onShowFileChooser(WebView from, ValueCallback<Uri[]> callback, FileChooserParams params) {
			if (upload != null) upload.onReceiveValue(null);
			upload = callback;
			// Android knows few of the extensions the page lists, so do not filter by them.
			pick(PICK_UPLOAD, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
			return true;
		}

		@Override
		public void onPermissionRequest(PermissionRequest request) {
			boolean audioOnly = request.getResources().length == 1
				&& PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0]);
			if (!audioOnly || !isOwn(request.getOrigin())) {
				request.deny();
			} else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
				request.grant(request.getResources());
			} else {
				if (microphone != null) microphone.deny();
				microphone = request;
				requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, ASK_MICROPHONE);
			}
		}
	}

	/**
	 * What the page can ask of Android. Embedded demos can reach this object
	 * too, so nothing here may act without the person choosing in a system
	 * screen, and nothing may return data.
	 */
	private class Bridge {
		@JavascriptInterface
		public void attachFiles() {
			runOnUiThread(() -> pick(PICK_ATTACHMENT, true));
		}

		@JavascriptInterface
		public void attachFolder() {
			runOnUiThread(() -> startForFile(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_FOLDER));
		}

		@JavascriptInterface
		public void chooseSyncFolder() {
			runOnUiThread(() -> startForFile(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
				.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION), PICK_SYNC_FOLDER));
		}

		@JavascriptInterface
		public void exportRecords() {
			runOnUiThread(() -> {
				if (ServerService.busy) toast(R.string.wait_for_work);
				else save("LearnHarness " + LocalDate.now() + ".zip", "application/zip", out -> Records.export(MainActivity.this, out));
			});
		}

		@JavascriptInterface
		public void restoreRecords() {
			runOnUiThread(() -> pick(PICK_EXPORT, false));
		}

		@JavascriptInterface
		public void saveFile(String name, String type, String base64) {
			byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
			runOnUiThread(() -> save(name, type, out -> out.write(bytes)));
		}

		@JavascriptInterface
		public void setAppearance(boolean dark, String background) {
			runOnUiThread(() -> applyAppearance(dark, background));
		}
	}

	@Override
	public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
		if (code != ASK_MICROPHONE || microphone == null) return;
		if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) microphone.grant(microphone.getResources());
		else microphone.deny();
		microphone = null;
	}

	// ── Files ────────────────────────────────────────────────────────────

	private void pick(int code, boolean multiple) {
		Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
			.addCategory(Intent.CATEGORY_OPENABLE)
			.setType("*/*")
			.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
		startForFile(intent, code);
	}

	private void save(String name, String type, Source source) {
		saving = source;
		startForFile(new Intent(Intent.ACTION_CREATE_DOCUMENT)
			.addCategory(Intent.CATEGORY_OPENABLE)
			.setType(type == null || type.isEmpty() ? "application/octet-stream" : type.split(";")[0])
			.putExtra(Intent.EXTRA_TITLE, name), SAVE_FILE);
	}

	private void startForFile(Intent intent, int code) {
		try {
			startActivityForResult(intent, code);
		} catch (ActivityNotFoundException none) {
			onActivityResult(code, RESULT_CANCELED, null);
		}
	}

	@Override
	protected void onActivityResult(int code, int result, Intent data) {
		List<Uri> chosen = new ArrayList<>();
		if (result == RESULT_OK && data != null) {
			ClipData clip = data.getClipData();
			if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) chosen.add(clip.getItemAt(i).getUri());
			else if (data.getData() != null) chosen.add(data.getData());
		}
		if (code == PICK_UPLOAD && upload != null) {
			upload.onReceiveValue(chosen.isEmpty() ? null : chosen.toArray(new Uri[0]));
			upload = null;
		} else if (code == PICK_ATTACHMENT && !chosen.isEmpty()) {
			new Thread(() -> attach(chosen, false), "attach").start();
		} else if (code == PICK_FOLDER && !chosen.isEmpty()) {
			new Thread(() -> attach(chosen, true), "attach").start();
		} else if (code == PICK_SYNC_FOLDER && !chosen.isEmpty()) {
			new Thread(() -> useSyncFolder(chosen.get(0)), "sync-folder").start();
		} else if (code == PICK_EXPORT && !chosen.isEmpty()) {
			confirmRestore(chosen.get(0));
		} else if (code == SAVE_FILE) {
			Source source = saving;
			saving = null;
			if (source != null && !chosen.isEmpty()) new Thread(() -> write(source, chosen.get(0)), "save").start();
		}
	}

	private InputStream openOwn(String url) throws IOException {
		HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
		connection.setInstanceFollowRedirects(false);
		connection.setRequestProperty("Cookie", CookieManager.getInstance().getCookie(url));
		if (connection.getResponseCode() != 200) throw new IOException("HTTP " + connection.getResponseCode());
		return connection.getInputStream();
	}

	private void write(Source source, Uri target) {
		try (OutputStream out = getContentResolver().openOutputStream(target, "wt")) {
			if (out == null) throw new IOException("The file could not be opened");
			source.writeTo(out);
			toast(R.string.saved);
		} catch (IOException | RuntimeException problem) {
			Log.e(ServerService.TAG, "Could not save", problem);
			toast(R.string.save_failed);
		}
	}

	private void confirmRestore(Uri export) {
		new AlertDialog.Builder(this)
			.setTitle(R.string.restore_title)
			.setMessage(R.string.restore_message)
			.setNegativeButton(android.R.string.cancel, null)
			.setPositiveButton(R.string.restore_confirm, (dialog, which) -> {
				if (ServerService.busy) toast(R.string.wait_for_work);
				else new Thread(() -> restore(export), "restore").start();
			})
			.show();
	}

	private void restore(Uri export) {
		try (InputStream in = getContentResolver().openInputStream(export)) {
			Records.stage(this, in);
		} catch (Records.TooNew newer) {
			toast(R.string.restore_too_new);
			return;
		} catch (Exception problem) {
			Log.e(ServerService.TAG, "Could not restore", problem);
			toast(R.string.restore_failed);
			return;
		}
		runOnUiThread(() -> {
			clear();
			place = "/"; // the lesson on screen may not be in the export
			ServerService.restore(this);
		});
	}

	/** Keep access to the folder after a restart, and tell the page that asked. */
	private void useSyncFolder(Uri tree) {
		JSONArray detail = new JSONArray();
		try {
			getContentResolver().takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
			detail.put(tree.toString());
			detail.put(displayName(DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))));
		} catch (RuntimeException refused) {
			Log.e(ServerService.TAG, "Could not use the folder", refused);
			toast(R.string.sync_folder_failed);
			return;
		}
		runOnUiThread(() -> {
			if (web != null) web.evaluateJavascript("window.dispatchEvent(new CustomEvent('lh:android-sync-folder', { detail: " + detail + " }))", null);
		});
	}

	/** The teacher reads files by path, so copy the chosen ones to where the server can. */
	private void attach(List<Uri> chosen, boolean folders) {
		toast(R.string.attaching);
		JSONArray paths = new JSONArray();
		for (Uri uri : chosen) {
			File copy = null;
			try {
				File place = new File(getFilesDir(), "home/Attachments");
				place.mkdirs();
				Uri document = folders ? DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri)) : uri;
				copy = unused(place, displayName(document));
				if (folders) copyFolder(uri, DocumentsContract.getTreeDocumentId(uri), copy);
				else copyFile(uri, copy);
				paths.put(copy.getPath());
			} catch (IOException | RuntimeException problem) {
				Log.e(ServerService.TAG, "Could not attach", problem);
				if (copy != null) delete(copy);
				toast(R.string.attach_failed);
			}
		}
		runOnUiThread(() -> {
			if (web != null) web.evaluateJavascript("window.dispatchEvent(new CustomEvent('lh:android-files', { detail: " + paths + " }))", null);
		});
	}

	private void copyFile(Uri from, File to) throws IOException {
		try (InputStream in = getContentResolver().openInputStream(from); OutputStream out = new FileOutputStream(to)) {
			copy(in, out);
		}
	}

	private void copyFolder(Uri tree, String id, File to) throws IOException {
		if (!to.mkdirs()) throw new IOException("Could not create " + to);
		String[] columns = { DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_DISPLAY_NAME };
		try (Cursor entries = getContentResolver().query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, id), columns, null, null, null)) {
			if (entries == null) throw new IOException("The folder could not be read");
			while (entries.moveToNext()) {
				File file = unused(to, safeName(entries.getString(2)));
				if (DocumentsContract.Document.MIME_TYPE_DIR.equals(entries.getString(1))) copyFolder(tree, entries.getString(0), file);
				else copyFile(DocumentsContract.buildDocumentUriUsingTree(tree, entries.getString(0)), file);
			}
		}
	}

	private static void delete(File file) {
		File[] children = file.listFiles();
		if (children != null) for (File child : children) delete(child);
		file.delete();
	}

	private String displayName(Uri uri) {
		String name = null;
		try (Cursor cursor = getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
			if (cursor != null && cursor.moveToFirst()) name = cursor.getString(0);
		}
		return safeName(name);
	}

	private static String safeName(String name) {
		// Another app chose this name: keep it to one harmless path segment.
		name = name == null ? "" : name.replaceAll("[/\\\\\\p{Cntrl}\"'`]", "_").replaceAll("^\\.+", "");
		if (name.length() > 100) name = name.substring(name.length() - 100);
		return name.isEmpty() ? "file" : name;
	}

	private static File unused(File folder, String name) {
		int dot = name.lastIndexOf('.');
		String stem = dot > 0 ? name.substring(0, dot) : name, end = dot > 0 ? name.substring(dot) : "";
		File file = new File(folder, name);
		for (int n = 2; file.exists(); n++) file = new File(folder, stem + " " + n + end);
		return file;
	}

	private static void copy(InputStream in, OutputStream out) throws IOException {
		if (in == null || out == null) throw new IOException("The file could not be opened");
		byte[] buffer = new byte[1 << 16];
		for (int count; (count = in.read(buffer)) > 0; ) out.write(buffer, 0, count);
	}

	private void toast(int message) {
		runOnUiThread(() -> Toast.makeText(this, message, Toast.LENGTH_SHORT).show());
	}

	// ── Screen ───────────────────────────────────────────────────────────

	@Override
	@SuppressWarnings("deprecation")
	public void onBackPressed() {
		if (web == null) {
			moveTaskToBack(true);
			return;
		}
		WebView page = web;
		page.evaluateJavascript(BACK, answer -> {
			if (page != web) return;
			if ("\"escape\"".equals(answer)) {
				page.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ESCAPE));
				page.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ESCAPE));
			} else if (!"\"handled\"".equals(answer)) {
				if (page.canGoBack()) page.goBack();
				else moveTaskToBack(true);
			}
		});
	}

	/** Keep the page clear of the system bars, the camera cutout and the keyboard. */
	private void fitSystemBars() {
		if (Build.VERSION.SDK_INT < 30) return; // adjustResize already does this
		getWindow().setDecorFitsSystemWindows(false);
		root.setOnApplyWindowInsetsListener((view, insets) -> {
			Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
			view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
			return WindowInsets.CONSUMED;
		});
	}

	@SuppressWarnings("deprecation")
	private void applyAppearance(boolean dark, String background) {
		int color;
		try {
			color = Color.parseColor(background);
		} catch (IllegalArgumentException unknown) {
			return;
		}
		root.setBackgroundColor(color);
		getWindow().setStatusBarColor(color);
		getWindow().setNavigationBarColor(color);
		if (Build.VERSION.SDK_INT >= 30) {
			int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
			getWindow().getInsetsController().setSystemBarsAppearance(dark ? 0 : light, light);
		} else {
			int light = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
			root.setSystemUiVisibility(dark ? 0 : light);
		}
	}
}
