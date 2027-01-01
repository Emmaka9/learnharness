package ai.learnharness.android

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream

/**
 * Learning records as one file the person keeps: lessons, graph and settings
 * (data/) and attached files (home/). API keys and sign-ins are never in it.
 */
internal object Records {
	private const val LABEL = "learnharness.json"
	private const val FORMAT = 1
	private val FOLDERS = listOf("data", "home")
	/** Downloaded again when needed, and far larger than everything else. */
	private val SKIPPED = setOf("data/dictation/models")

	class Unreadable(message: String) : IOException(message)
	class TooNew : IOException()

	private fun staged(context: Context) = File(context.filesDir, "restore")
	private fun replaced(context: Context, folder: String) = File(context.filesDir, "$folder.old")

	@JvmStatic
	fun export(context: Context, output: OutputStream) {
		ZipOutputStream(output.buffered(1 shl 16)).use { zip ->
			zip.putNextEntry(ZipEntry(LABEL))
			zip.write(JSONObject().put("format", FORMAT).put("build", build(context)).toString().toByteArray())
			zip.closeEntry()
			for (folder in FOLDERS) add(zip, File(context.filesDir, folder), folder)
		}
	}

	private fun add(zip: ZipOutputStream, file: File, name: String) {
		if (name in SKIPPED || Files.isSymbolicLink(file.toPath())) return
		if (file.isDirectory) {
			zip.putNextEntry(ZipEntry("$name/"))
			zip.closeEntry()
			file.listFiles().orEmpty().sorted().forEach { add(zip, it, "$name/${it.name}") }
		} else if (file.isFile) {
			zip.putNextEntry(ZipEntry(name))
			file.inputStream().use { it.copyTo(zip) }
			zip.closeEntry()
		}
	}

	/** Unpack an export beside the current records, which stay as they are. */
	@JvmStatic
	fun stage(context: Context, input: InputStream) {
		val target = staged(context)
		target.deleteRecursively()
		try {
			val root = target.canonicalPath + File.separator
			ZipInputStream(input.buffered(1 shl 16)).use { zip ->
				val label = zip.nextEntry
				if (label?.name != LABEL) throw Unreadable("Not a LearnHarness export")
				val about = JSONObject(zip.readBytes().decodeToString())
				if (about.getInt("format") > FORMAT || about.getLong("build") > build(context)) throw TooNew()
				while (true) {
					val entry = zip.nextEntry ?: break
					val file = File(target, entry.name)
					if (!(file.canonicalPath + File.separator).startsWith(root) || entry.name.substringBefore('/') !in FOLDERS) {
						throw Unreadable("Unexpected entry: ${entry.name}")
					}
					if (entry.isDirectory) file.mkdirs()
					else {
						file.parentFile!!.mkdirs()
						file.outputStream().use { zip.copyTo(it) }
					}
				}
			}
			if (!File(target, "data").isDirectory) throw Unreadable("The export holds no records")
			// Last, so an interrupted unpack is never put in place.
			File(target, LABEL).writeText("{}")
		} catch (problem: Exception) {
			target.deleteRecursively()
			throw problem
		}
	}

	/**
	 * Called before the server starts. Puts staged records in place if asked,
	 * and finishes or undoes a replacement that was cut off half way.
	 */
	fun settle(context: Context, restore: Boolean) {
		val staged = staged(context)
		if (restore && File(staged, LABEL).isFile) {
			for (folder in FOLDERS) {
				val next = File(staged, folder)
				if (!next.isDirectory) continue
				val now = File(context.filesDir, folder)
				val old = replaced(context, folder)
				old.deleteRecursively()
				if (now.exists() && !now.renameTo(old)) throw IOException("Could not set the current $folder aside")
				if (!next.renameTo(now)) {
					old.renameTo(now)
					throw IOException("Could not restore $folder")
				}
				// The speech model is not in an export. Keep the one already here.
				if (folder == "data") {
					val model = File(old, "dictation/models")
					val place = File(now, "dictation/models")
					if (model.isDirectory && !place.exists()) {
						place.parentFile!!.mkdirs()
						model.renameTo(place)
					}
				}
			}
		}
		for (folder in FOLDERS) {
			val old = replaced(context, folder)
			val now = File(context.filesDir, folder)
			if (old.exists() && !now.exists()) old.renameTo(now)
			old.deleteRecursively()
		}
		staged.deleteRecursively()
	}

	@Suppress("DEPRECATION") // longVersionCode needs Android 9
	private fun build(context: Context) = context.packageManager.getPackageInfo(context.packageName, 0).versionCode.toLong()
}
