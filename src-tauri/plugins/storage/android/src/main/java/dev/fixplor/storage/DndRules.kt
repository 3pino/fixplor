package dev.fixplor.storage

import java.io.File
import java.io.InputStream
import java.io.OutputStream

/**
 * Pure validation and sanitization helpers for Android cross-app drag and drop.
 * Kept free of Android framework classes so it can be unit-tested on the JVM.
 */
object DndRules {
  const val MAX_NAME_BYTES = 255
  private const val DEFAULT_NAME = "file"
  private val SAFE_EXT = Regex("^[a-zA-Z0-9]{1,16}$")

  val INTERNAL_MIME_TYPES: Set<String> = setOf(
    "application/x-explorer-kit-items",
    "application/x-explorer-kit-has-dir",
    "application/x-fixplor-bookmark",
    "application/x-fixplor-tab",
  )

  /**
   * Ignore drags originating in this process (including our own outgoing drag)
   * and drags carrying Fixplor's internal HTML5 drag MIME types.
   */
  fun shouldIgnoreDragStart(hasLocalState: Boolean, mimeTypes: List<String>): Boolean {
    if (hasLocalState) return true
    return mimeTypes.any { it.lowercase() in INTERNAL_MIME_TYPES }
  }

  /**
   * Only accept content:// URIs from other apps. Reject file:// and any authority
   * belonging to our own package so a drop can never read private app files.
   */
  fun isSafeIncomingUri(
    scheme: String?,
    authority: String?,
    userInfo: String?,
    ownPackageName: String,
  ): Boolean {
    if (scheme == null || !scheme.equals("content", ignoreCase = true)) return false
    if (authority.isNullOrBlank()) return false
    if (!userInfo.isNullOrEmpty()) return false
    if (ownPackageName.isNotEmpty()) {
      if (authority.equals(ownPackageName, ignoreCase = true)) return false
      if (authority.startsWith("$ownPackageName.", ignoreCase = true)) return false
    }
    return true
  }

  /**
   * Turn an untrusted display name into a single safe basename (no separators,
   * no control characters, never "." or "..", capped to 255 UTF-8 bytes).
   */
  fun sanitizeFileName(raw: String?, fallbackExt: String? = null): String {
    val base = (raw ?: "")
      .substringAfterLast('/')
      .substringAfterLast('\\')
      .filterNot { it == '\u0000' || it.code < 0x20 || it.code == 0x7f }
      .map { if (it in ":*?\"<>|") '_' else it }
      .joinToString("")
      .trim()

    val valid = if (base.isEmpty() || base == "." || base == "..") {
      val ext = fallbackExt?.trim()?.trimStart('.')
      if (ext != null && SAFE_EXT.matches(ext)) "$DEFAULT_NAME.$ext" else DEFAULT_NAME
    } else {
      base
    }

    return truncateUtf8PreservingExt(valid, MAX_NAME_BYTES)
  }

  private fun truncateUtf8PreservingExt(name: String, maxBytes: Int): String {
    if (name.toByteArray(Charsets.UTF_8).size <= maxBytes) return name
    val dot = name.lastIndexOf('.')
    val ext = if (dot > 0 && dot < name.length - 1) name.substring(dot) else ""
    val extBytes = ext.toByteArray(Charsets.UTF_8).size
    val useExt = if (extBytes < maxBytes - 1) ext else ""
    val stemLimit = maxBytes - useExt.toByteArray(Charsets.UTF_8).size
    val stemSource = if (useExt.isNotEmpty()) name.substring(0, dot) else name
    val sb = StringBuilder()
    var used = 0
    var i = 0
    while (i < stemSource.length) {
      val cp = stemSource.codePointAt(i)
      val charCount = Character.charCount(cp)
      val chunk = stemSource.substring(i, i + charCount)
      val len = chunk.toByteArray(Charsets.UTF_8).size
      if (used + len > stemLimit) break
      sb.append(chunk)
      used += len
      i += charCount
    }
    val result = sb.toString() + useExt
    return if (result.isEmpty() || result == "." || result == "..") DEFAULT_NAME else result
  }

  fun mimeTypesFor(mimes: List<String>): Array<String> {
    val clean = LinkedHashSet<String>()
    for (m in mimes) {
      val trimmed = m.trim()
      if (trimmed.isNotEmpty()) clean.add(trimmed)
    }
    return if (clean.isEmpty()) arrayOf("*/*") else clean.toTypedArray()
  }

  fun toCssPx(px: Float, density: Float): Float =
    if (density > 0f && density.isFinite()) px / density else px

  /**
   * Copy a stream in fixed-size chunks without buffering the whole file in memory.
   */
  fun copyStream(input: InputStream, output: OutputStream, bufferSize: Int = 64 * 1024): Long {
    val buf = ByteArray(bufferSize)
    var total = 0L
    while (true) {
      val n = input.read(buf)
      if (n < 0) break
      output.write(buf, 0, n)
      total += n
    }
    return total
  }

  /**
   * Remove stale staging directories under [root]. Passing [maxAgeMs] <= 0 removes all children.
   */
  fun cleanupStaleDirs(root: File, maxAgeMs: Long, nowMs: Long = System.currentTimeMillis()) {
    val children = root.listFiles() ?: return
    for (child in children) {
      if (maxAgeMs <= 0L || nowMs - child.lastModified() >= maxAgeMs) {
        child.deleteRecursively()
      }
    }
  }
}
