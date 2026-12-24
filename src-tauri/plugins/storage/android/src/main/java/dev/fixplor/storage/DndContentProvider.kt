package dev.fixplor.storage

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

/**
 * Serves deferred cross-app drag URIs (`content://<package>.dndprovider/<token>`).
 * Downloads only happen when another app invokes openFile() on a binder thread;
 * metadata queries (DISPLAY_NAME, SIZE, MIME) answer immediately from memory.
 */
class DndContentProvider : ContentProvider() {
  companion object {
    const val DND_OUT_DIR = "dnd-out"
    val registry = DndDeferredRegistry()
    @Volatile
    var onOpenRequested: ((token: String, key: String) -> Unit)? = null
    @Volatile
    var onOpenTimeout: ((token: String, key: String) -> Unit)? = null

    fun uriFor(packageName: String, token: String): Uri =
      Uri.Builder()
        .scheme("content")
        .authority("$packageName.dndprovider")
        .appendPath(token)
        .build()

    fun tokenOf(uri: Uri): String? {
      val segments = uri.pathSegments
      if (segments.size != 1) return null
      return segments[0]
    }
  }

  override fun onCreate(): Boolean = true

  private fun rootCanonical(): String {
    val ctx = context ?: throw FileNotFoundException("準備できませんでした")
    return File(ctx.cacheDir, DND_OUT_DIR).canonicalPath
  }

  override fun getType(uri: Uri): String? {
    val token = tokenOf(uri) ?: return null
    return registry.queryMeta(token)?.mime
  }

  override fun query(
    uri: Uri,
    projection: Array<out String>?,
    selection: String?,
    selectionArgs: Array<out String>?,
    sortOrder: String?,
  ): Cursor? {
    val meta = registry.queryMeta(tokenOf(uri)) ?: return null
    val cols = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
    val cursor = MatrixCursor(cols, 1)
    val row = Array<Any?>(cols.size) { i ->
      when (cols[i]) {
        OpenableColumns.DISPLAY_NAME -> meta.displayName
        OpenableColumns.SIZE -> if (meta.size >= 0L) meta.size else null
        else -> null
      }
    }
    cursor.addRow(row)
    return cursor
  }

  override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
    val token = tokenOf(uri) ?: throw FileNotFoundException("無効な指定です")
    val handler = onOpenRequested ?: throw FileNotFoundException("アプリが準備できていません")
    val file = registry.openOrAwait(
      token = token,
      mode = mode,
      rootCanonical = rootCanonical(),
      onTimeout = { tok, key -> onOpenTimeout?.invoke(tok, key) },
    ) { tok, key ->
      handler(tok, key)
    }
    return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
  }

  override fun insert(uri: Uri, values: ContentValues?): Uri? =
    throw UnsupportedOperationException("読み取りのみ対応しています")

  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int =
    throw UnsupportedOperationException("読み取りのみ対応しています")

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int =
    throw UnsupportedOperationException("読み取りのみ対応しています")
}
