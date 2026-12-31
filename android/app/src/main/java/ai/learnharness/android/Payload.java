package ai.learnharness.android;

import android.content.Context;
import android.system.Os;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/** Unpacks the server from the APK into private storage, once per app version. */
final class Payload {
	private Payload() {}

	static boolean isReady(Context context) throws IOException {
		File marker = new File(directory(context), ".id");
		return marker.isFile() && read(Files.newInputStream(marker.toPath())).equals(assetId(context));
	}

	static File directory(Context context) {
		// Not backed up: the APK can always recreate it.
		return new File(context.getNoBackupFilesDir(), "server");
	}

	static void unpack(Context context) throws Exception {
		File target = directory(context);
		File staging = new File(target.getPath() + ".new");
		delete(staging);
		String root = staging.getCanonicalPath() + File.separator;
		byte[] buffer = new byte[1 << 16];
		try (ZipInputStream zip = new ZipInputStream(new BufferedInputStream(context.getAssets().open("server.zip"), 1 << 16))) {
			for (ZipEntry entry; (entry = zip.getNextEntry()) != null; ) {
				File file = new File(staging, entry.getName());
				if (!(file.getCanonicalPath() + File.separator).startsWith(root)) throw new IOException("Unsafe path in server.zip");
				if (entry.isDirectory()) {
					file.mkdirs();
					continue;
				}
				file.getParentFile().mkdirs();
				try (OutputStream out = new BufferedOutputStream(new FileOutputStream(file), 1 << 16)) {
					for (int count; (count = zip.read(buffer)) > 0; ) out.write(buffer, 0, count);
				}
			}
		}
		for (String line : read(Files.newInputStream(new File(staging, "links.txt").toPath())).split("\n")) {
			if (line.isEmpty()) continue;
			String[] link = line.split("\t");
			File file = new File(staging, link[0]);
			file.getParentFile().mkdirs();
			Os.symlink(link[1], file.getPath());
		}
		// The marker goes in last, so an interrupted unpack is never used.
		Files.write(new File(staging, ".id").toPath(), assetId(context).getBytes(StandardCharsets.UTF_8));
		delete(target);
		if (!staging.renameTo(target)) throw new IOException("Could not install the server files");
	}

	private static String assetId(Context context) throws IOException {
		return read(context.getAssets().open("server.id")).trim();
	}

	static String read(InputStream input) throws IOException {
		try (InputStream in = input) {
			java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
			byte[] buffer = new byte[8192];
			for (int count; (count = in.read(buffer)) > 0; ) out.write(buffer, 0, count);
			return out.toString("UTF-8");
		}
	}

	private static void delete(File file) throws IOException {
		// Never follow a link: the server's links point at its own packages.
		if (file.isDirectory() && !Files.isSymbolicLink(file.toPath())) {
			File[] children = file.listFiles();
			if (children != null) for (File child : children) delete(child);
		}
		Files.deleteIfExists(file.toPath());
	}
}
