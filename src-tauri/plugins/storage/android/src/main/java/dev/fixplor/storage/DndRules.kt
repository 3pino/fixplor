package dev.fixplor.storage

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.hypot

/**
 * Pure validation and sanitization helpers for Android cross-app drag and drop.
 * Kept free of Android framework classes so it can be unit-tested on the JVM.
 */
object DndRules {
  const val MAX_NAME_BYTES = 255
  const val MAX_DROP_FILES = 100
  const val MAX_DROP_TOTAL_BYTES = 4L * 1024 * 1024 * 1024
  const val MIN_FREE_SPACE_BYTES = 64L * 1024 * 1024
  const val DRAG_MOVE_THRESHOLD_CSS_PX = 10f
  const val MIME_URI_LIST = "text/uri-list"
  /** The type of an outgoing drag that holds only folders. It is one of [INTERNAL_MIME_TYPES]. */
  const val MIME_FOLDER_ONLY = "application/x-explorer-kit-has-dir"
  private const val DEFAULT_NAME = "file"
  private val SAFE_EXT = Regex("^[a-zA-Z0-9]{1,16}$")

  val INTERNAL_MIME_TYPES: Set<String> = setOf(
    "application/x-explorer-kit-items",
    "application/x-explorer-kit-has-dir",
    "application/x-fixplor-bookmark",
    "application/x-fixplor-tab",
  )

  private val TEXT_ONLY_MIME_TYPES: Set<String> = setOf(
    "text/plain",
    "text/html",
  )

  class DropCancelledException : IOException("取り消しました")
  class DropLimitException(message: String) : IOException(message)

  enum class DragDecision {
    OWN_DRAG,
    IGNORE_TO_WEBVIEW,
    EXTERNAL_ACCEPT,
  }

  /**
   * Remembers how the current drag was classified at ACTION_DRAG_STARTED.
   * OWN_DRAG and EXTERNAL_ACCEPT are consumed natively until ACTION_DRAG_ENDED.
   * IGNORE_TO_WEBVIEW returns false until ACTION_DRAG_ENDED so WebView keeps internal/text drags.
   */
  class DragEventGate {
    private var decision = DragDecision.IGNORE_TO_WEBVIEW

    fun onStarted(decision: DragDecision): Boolean {
      this.decision = decision
      return decision != DragDecision.IGNORE_TO_WEBVIEW
    }

    fun onStarted(ignored: Boolean): Boolean =
      onStarted(if (ignored) DragDecision.IGNORE_TO_WEBVIEW else DragDecision.EXTERNAL_ACCEPT)

    fun current(): DragDecision = decision

    fun shouldProcess(isEnded: Boolean): Boolean {
      val allow = decision == DragDecision.EXTERNAL_ACCEPT
      if (isEnded) decision = DragDecision.IGNORE_TO_WEBVIEW
      return allow
    }

    fun consume(isEnded: Boolean): DragDecision {
      val d = decision
      if (isEnded) decision = DragDecision.IGNORE_TO_WEBVIEW
      return d
    }
  }

  /**
   * Single-shot token attached as Android DragEvent.localState for Fixplor's own outgoing drags.
   * Ensures a move drop can never be handled twice even if duplicate ACTION_DROP events arrive.
   */
  class OwnDragToken(val dragId: String, initialRotation: Int? = null) {
    private val claimed = AtomicBoolean(false)
    @Volatile private var hasOrigin = false
    @Volatile private var originX = 0f
    @Volatile private var originY = 0f
    @Volatile private var startRotation: Int? = initialRotation
    @Volatile var rotated = false
      private set
    @Volatile private var rawMoved = false
    val moved: Boolean get() = rawMoved

    fun tryClaim(): Boolean = claimed.compareAndSet(false, true)

    @Volatile private var outside = false
    /** Released outside this app's screen: the drag left the view and was never dropped in it. */
    val droppedOutside: Boolean get() = outside && !claimed.get()

    /** ACTION_DRAG_EXITED. The next position inside the view clears it. */
    fun recordExit() {
      outside = true
    }

    /**
     * Track display rotation changes so rotating while holding a long-press drag
     * resets the origin and moved state instead of misinterpreting the jump as a move.
     */
    fun recordRotation(rotation: Int?) {
      if (rotation == null) return
      val initial = startRotation
      if (initial == null) {
        startRotation = rotation
        return
      }
      if (rotation != initial) {
        startRotation = rotation
        rotated = true
        hasOrigin = false
        rawMoved = false
      }
    }

    /**
     * Track drag positions in CSS px to detect whether the user moved before lifting.
     * Catches drag-away-and-back gestures so lift-without-moving stays distinct from a drop.
     */
    fun recordPosition(x: Float, y: Float, threshold: Float = DRAG_MOVE_THRESHOLD_CSS_PX) {
      if (!x.isFinite() || !y.isFinite()) return
      outside = false
      if (!hasOrigin) {
        originX = x
        originY = y
        hasOrigin = true
        return
      }
      if (!rawMoved && hypot((x - originX).toDouble(), (y - originY).toDouble()) >= threshold) {
        rawMoved = true
      }
    }
  }

  /**
   * Classify an ACTION_DRAG_STARTED event:
   * - Same-app outgoing drag (marked with our own session object): OWN_DRAG (never leaks to WebView as external Files).
   * - Any other localState, Fixplor internal HTML5 MIME types, or text-only drags: IGNORE_TO_WEBVIEW.
   * - Everything else: EXTERNAL_ACCEPT (copied as read-only from another app).
   */
  fun classifyDragStart(isOwnDrag: Boolean, hasLocalState: Boolean, mimeTypes: List<String>): DragDecision {
    if (isOwnDrag) return DragDecision.OWN_DRAG
    if (shouldIgnoreDragStart(hasLocalState, mimeTypes)) return DragDecision.IGNORE_TO_WEBVIEW
    return DragDecision.EXTERNAL_ACCEPT
  }

  /**
   * Ignore drags originating in this process (including our own outgoing drag),
   * drags carrying Fixplor's internal HTML5 drag MIME types, and text-only drags
   * (so input fields and internal text drags remain handled by WebView).
   */
  fun shouldIgnoreDragStart(hasLocalState: Boolean, mimeTypes: List<String>): Boolean {
    if (hasLocalState) return true
    val lower = mimeTypes.map { it.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }
    if (lower.any { it in INTERNAL_MIME_TYPES }) return true
    if (lower.isNotEmpty() && lower.all { it in TEXT_ONLY_MIME_TYPES }) return true
    return false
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
   * Only allow serving outgoing drag files located strictly inside the app's dnd-out cache root.
   */
  fun isSafeOutgoingFile(fileCanonicalPath: String, allowedRootCanonicalPath: String): Boolean {
    val root = allowedRootCanonicalPath.trimEnd('/')
    if (root.isEmpty()) return false
    return fileCanonicalPath.startsWith("$root/")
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

  /**
   * Make [name] unique within [usedLower] (case-insensitive) by appending " (2)", " (3)", ...
   * before the extension while staying within [MAX_NAME_BYTES] UTF-8 bytes.
   */
  fun uniqueFileName(name: String, usedLower: MutableSet<String>): String {
    val firstKey = name.lowercase(Locale.ROOT)
    if (usedLower.add(firstKey)) return name
    val dot = name.lastIndexOf('.')
    val hasExt = dot > 0 && dot < name.length - 1
    val stem = if (hasExt) name.substring(0, dot) else name
    val ext = if (hasExt) name.substring(dot) else ""
    var n = 2
    while (true) {
      val suffix = " ($n)$ext"
      val limit = (MAX_NAME_BYTES - suffix.toByteArray(Charsets.UTF_8).size).coerceAtLeast(1)
      val candidate = truncateUtf8Bytes(stem, limit) + suffix
      val key = candidate.lowercase(Locale.ROOT)
      if (usedLower.add(key)) return candidate
      n++
    }
  }

  private fun truncateUtf8PreservingExt(name: String, maxBytes: Int): String {
    if (name.toByteArray(Charsets.UTF_8).size <= maxBytes) return name
    val dot = name.lastIndexOf('.')
    val ext = if (dot > 0 && dot < name.length - 1) name.substring(dot) else ""
    val extBytes = ext.toByteArray(Charsets.UTF_8).size
    val useExt = if (extBytes < maxBytes - 1) ext else ""
    val stemLimit = maxBytes - useExt.toByteArray(Charsets.UTF_8).size
    val stemSource = if (useExt.isNotEmpty()) name.substring(0, dot) else name
    val result = truncateUtf8Bytes(stemSource, stemLimit) + useExt
    return if (result.isEmpty() || result == "." || result == "..") DEFAULT_NAME else result
  }

  private fun truncateUtf8Bytes(source: String, maxBytes: Int): String {
    val sb = StringBuilder()
    var used = 0
    var i = 0
    while (i < source.length) {
      val cp = source.codePointAt(i)
      val charCount = Character.charCount(cp)
      val chunk = source.substring(i, i + charCount)
      val len = chunk.toByteArray(Charsets.UTF_8).size
      if (used + len > maxBytes) break
      sb.append(chunk)
      used += len
      i += charCount
    }
    return sb.toString()
  }

  fun mimeTypesFor(mimes: List<String>): Array<String> {
    val clean = LinkedHashSet<String>()
    for (m in mimes) {
      val trimmed = m.trim()
      if (trimmed.isNotEmpty()) clean.add(trimmed)
    }
    return if (clean.isEmpty()) arrayOf("*/*") else clean.toTypedArray()
  }

  /**
   * MIME types for outgoing cross-app drags. Always includes `text/uri-list`
   * so receivers that ignore text-only drags still accept `.txt` / `.md` / `.log` files.
   */
  fun outgoingMimeTypesFor(mimes: List<String>): Array<String> {
    val list = mimeTypesFor(mimes).toMutableList()
    if (list.none { it.equals(MIME_URI_LIST, ignoreCase = true) }) {
      list.add(MIME_URI_LIST)
    }
    return list.toTypedArray()
  }

  /**
   * R1: Only evict finished drop sessions that were never handed out to JS.
   * Sessions already resolved to JS may still be copying or waiting on overwrite confirmation.
   */
  fun shouldEvictSession(
    done: Boolean,
    hasWaiter: Boolean,
    resolved: Boolean,
    createdAtMs: Long,
    nowMs: Long,
    ttlMs: Long,
  ): Boolean = done && !hasWaiter && !resolved && nowMs - createdAtMs >= ttlMs

  fun toCssPx(px: Float, density: Float): Float =
    if (density > 0f && density.isFinite()) px / density else px

  /**
   * Copy a stream in fixed-size chunks without buffering the whole file in memory,
   * enforcing [maxBytes] and cooperative cancellation.
   */
  fun copyStreamBounded(
    input: InputStream,
    output: OutputStream,
    maxBytes: Long = MAX_DROP_TOTAL_BYTES,
    isCancelled: () -> Boolean = { false },
    limitMessage: String = "大きすぎます",
    bufferSize: Int = 64 * 1024,
  ): Long {
    val buf = ByteArray(bufferSize)
    var total = 0L
    while (true) {
      if (isCancelled()) throw DropCancelledException()
      val n = input.read(buf)
      if (n < 0) break
      if (isCancelled()) throw DropCancelledException()
      total += n
      if (total > maxBytes) throw DropLimitException(limitMessage)
      output.write(buf, 0, n)
    }
    return total
  }

  fun isNoSpaceError(err: Throwable): Boolean {
    var cur: Throwable? = err
    while (cur != null) {
      val msg = cur.message?.lowercase(Locale.ROOT) ?: ""
      if (msg.contains("enospc") || msg.contains("no space left")) return true
      cur = cur.cause
    }
    return false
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
