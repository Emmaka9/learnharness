package ai.learnharness.android

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/**
 * The folder this phone shares its records through, for the server
 * (src/store/sync-folder.ts). The person chose it in Android's own screen, so
 * the app can reach it only through the app that provides it: the phone's
 * storage, or a cloud drive that offers its folders there.
 */
internal object SyncFolder {
	/** A cloud drive answers at first with what it has, and says that more is coming. */
	private const val LOADING_MS = 20_000L
	/** Document ids by tree and path, so that a file needs no new search. */
	private val known = ConcurrentHashMap<Pair<String, String>, String>()

	private class Entry(val id: String, val name: String, val folder: Boolean, val size: Long, val modified: Long)

	fun answer(context: Context, params: JSONObject): Any {
		val tree = Uri.parse(params.getString("tree"))
		val path = params.getString("path")
		if (context.contentResolver.persistedUriPermissions.none { it.uri == tree && it.isReadPermission && it.isWritePermission }) {
			throw IOException("LearnHarness may not open this folder any more. Choose it again.")
		}
		return when (val op = params.getString("op")) {
			"list" -> list(context, tree, path)
			"read" -> retry(tree) { read(context, tree, path, File(params.getString("file"))) }
			"write" -> retry(tree) { write(context, tree, path, File(params.getString("file"))) }
			"remove" -> retry(tree) { find(context, tree, path)?.let { DocumentsContract.deleteDocument(context.contentResolver, document(tree, it)) }; known.remove(key(tree, path)); true }
			else -> throw IllegalArgumentException("Unknown step: $op")
		}
	}

	private fun key(tree: Uri, path: String) = tree.toString() to path
	private fun document(tree: Uri, id: String): Uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)

	/** A document can be replaced under its name, by the cloud or by hand. Then look for it again, once. */
	private fun retry(tree: Uri, step: () -> Boolean): Boolean = try {
		step()
	} catch (gone: Exception) {
		if (gone !is FileNotFoundException && gone !is IllegalArgumentException) throw gone
		known.keys.removeAll { it.first == tree.toString() }
		step()
	}

	private fun children(context: Context, tree: Uri, id: String): List<Entry> {
		val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
		context.contentResolver.refresh(uri, null, null) // a cloud drive may have news
		val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED)
		val deadline = SystemClock.elapsedRealtime() + LOADING_MS
		while (true) {
			val entries = ArrayList<Entry>()
			val cursor = context.contentResolver.query(uri, columns, null, null, null) ?: throw IOException("The folder could not be read")
			val loading = cursor.use {
				while (it.moveToNext()) {
					entries.add(Entry(it.getString(0), it.getString(1) ?: continue, it.getString(2) == Document.MIME_TYPE_DIR, it.getLong(3), it.getLong(4)))
				}
				it.extras.getBoolean(DocumentsContract.EXTRA_LOADING)
			}
			// Some drives allow one name twice. The later one counts.
			if (!loading) return entries.sortedBy { it.modified }.associateBy { it.name }.values.toList()
			if (SystemClock.elapsedRealtime() > deadline) throw IOException("The folder is still loading")
			Thread.sleep(500)
		}
	}

	private fun find(context: Context, tree: Uri, path: String): String? {
		if (path.isEmpty()) return DocumentsContract.getTreeDocumentId(tree)
		known[key(tree, path)]?.let { return it }
		val parent = path.substringBeforeLast('/', "")
		val folder = find(context, tree, parent) ?: return null
		for (entry in children(context, tree, folder)) known[key(tree, if (parent.isEmpty()) entry.name else "$parent/${entry.name}")] = entry.id
		return known[key(tree, path)]
	}

	private fun list(context: Context, tree: Uri, path: String): String {
		var entries: List<Entry>? = null
		try {
			retry(tree) {
				entries = find(context, tree, path)?.let { children(context, tree, it) }
				true
			}
		} catch (none: FileNotFoundException) {
			return "null"
		}
		val found = entries ?: return "null"
		val prefix = if (path.isEmpty()) "" else "$path/"
		known.keys.removeAll { (of, name) -> of == tree.toString() && name.startsWith(prefix) && name.length > prefix.length && '/' !in name.substring(prefix.length) }
		return JSONArray().apply {
			for (entry in found) {
				known[key(tree, prefix + entry.name)] = entry.id
				put(JSONObject().put("name", entry.name).put("size", entry.size).put("modified", entry.modified).put("folder", entry.folder))
			}
		}.toString()
	}

	private fun read(context: Context, tree: Uri, path: String, into: File): Boolean {
		val id = find(context, tree, path) ?: return false
		val input = context.contentResolver.openInputStream(document(tree, id)) ?: throw FileNotFoundException(path)
		input.use { from -> into.outputStream().use { from.copyTo(it) } }
		return true
	}

	private fun write(context: Context, tree: Uri, path: String, from: File): Boolean {
		val resolver = context.contentResolver
		find(context, tree, path)?.let { id ->
			try {
				val output = resolver.openOutputStream(document(tree, id), "wt") ?: throw FileNotFoundException(path)
				output.use { to -> from.inputStream().use { it.copyTo(to) } }
				return true
			} catch (refused: Exception) {
				if (refused !is IOException && refused !is IllegalArgumentException && refused !is UnsupportedOperationException) throw refused
				// Not every provider can empty a file. What is left of a longer one would damage it, so start a new one.
				DocumentsContract.deleteDocument(resolver, document(tree, id))
				known.remove(key(tree, path))
			}
		}
		val parent = path.substringBeforeLast('/', "")
		val created = create(context, tree, folder(context, tree, parent), "application/octet-stream", path.substringAfterLast('/'))
		val output = resolver.openOutputStream(document(tree, created), "w") ?: throw FileNotFoundException(path)
		output.use { to -> from.inputStream().use { it.copyTo(to) } }
		known[key(tree, path)] = created
		return true
	}

	private fun folder(context: Context, tree: Uri, path: String): String = find(context, tree, path)
		?: create(context, tree, folder(context, tree, path.substringBeforeLast('/', "")), Document.MIME_TYPE_DIR, path.substringAfterLast('/')).also { known[key(tree, path)] = it }

	private fun create(context: Context, tree: Uri, parent: String, type: String, name: String): String {
		val resolver = context.contentResolver
		val made = DocumentsContract.createDocument(resolver, document(tree, parent), type, name) ?: throw IOException("Could not create $name")
		val named = resolver.query(made, arrayOf(Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
		if (named != null && named != name) { // a provider may change a name, and nobody would find the file
			DocumentsContract.deleteDocument(resolver, made)
			throw IOException("This folder changes file names ($name became $named)")
		}
		return DocumentsContract.getDocumentId(made)
	}
}
