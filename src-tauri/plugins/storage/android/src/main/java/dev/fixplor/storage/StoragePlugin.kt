package dev.fixplor.storage

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.OpenableColumns
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.view.DragEvent
import android.view.View
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.InputStream
import java.security.KeyStore
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import kotlin.math.abs

@InvokeArg
class OpenFileArgs {
  lateinit var path: String
}

@InvokeArg
class FileOperationsArgs {
  var active: Boolean = false
}

@InvokeArg
class SecretArgs {
  lateinit var id: String
  var value: String? = null
}

@InvokeArg
class DragShadowStyleArg {
  var bg: String? = null
  var surface2: String? = null
  var border: String? = null
  var text: String? = null
  var textMuted: String? = null
  var accent: String? = null
  var accentSoft: String? = null
  var shadow: String? = null
  var widthDp: Float? = null
  var heightDp: Float? = null
  var offsetYDp: Float? = null
  var radiusDp: Float? = null
  var padXDp: Float? = null
  var gapDp: Float? = null
  var textSizeDp: Float? = null
  var borderWidthDp: Float? = null
  var stackOffsetDp: Float? = null
  var iconTileSizeDp: Float? = null
  var iconTileRadiusDp: Float? = null
  var iconSizeDp: Float? = null
  var shadowPadDp: Float? = null
  var shadowSpreadDp: Float? = null
  var shadowOffsetYDp: Float? = null
  var grabMs: Long? = null
  var animStartScale: Float? = null
  var animPopScale: Float? = null
  var animTotalRatio: Float? = null
  var animStartStop: Float? = null
  var animPopStop: Float? = null
  var cardPng: String? = null
  var cardScale: Float? = null
  var viewportWidthCss: Float? = null
  var cardHotXCss: Float? = null
  var cardHotYCss: Float? = null
  var cardGrabXDp: Float? = null
  var cardWidthCss: Float? = null
  var cardHeightCss: Float? = null
  var rowTextSizeCss: Float? = null
  var rowTextRatio: Float? = null
  var rowIconSizeCss: Float? = null
  var textZoom: Float? = null
  var devicePixelRatio: Float? = null
}

@InvokeArg
class StartDragArgs {
  var paths: List<String>? = null
  var dragId: String? = null
  var shadowStyle: DragShadowStyleArg? = null
}

@InvokeArg
class DeferredDragItemArg {
  /** A folder: dragged inside this app only (no URI is made for it). */
  var dir: Boolean = false
  var key: String? = null
  var name: String? = null
  var mime: String? = null
  var size: Long = -1L
}

@InvokeArg
class StartDeferredDragArgs {
  var items: List<DeferredDragItemArg>? = null
  var dragId: String? = null
  var shadowStyle: DragShadowStyleArg? = null
}

@InvokeArg
class ProvideDndFileArgs {
  var token: String? = null
  var path: String? = null
  var error: String? = null
}

@InvokeArg
class DndSessionArgs {
  var id: Long = 0
}

/**
 * 全ファイルへのアクセス（check・request）と、資格情報の箱（secretGet・secretSet・secretDelete）。
 * 資格情報は、Rust（OsStore）からだけ呼ぶ。WebView の JS へは権限を出さない（default.toml に入れない）。
 *
 * 全ファイルへのアクセス: Android 11 以上は「すべてのファイルへのアクセス」の許可、Android 10 以下は保存領域（読み書き）の許可。
 * ここは確認だけ。与えるのは tauri-plugin-shizuku の「直す」（all_files。Shizuku の shell で付ける）。
 */
@TauriPlugin
class StoragePlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    private const val KEY_ALIAS = "fixplor-secrets"
    private const val SECRET_DIR = "secrets"
    private const val DND_DIR = "dnd-inbox"
    private const val MAX_DROP_SESSIONS = 4
    private const val SESSION_TTL_MS = 60_000L
    private const val HOVER_MIN_DELTA_PX = 4f
  }

  private data class DropItem(val rel: String, val size: Long, val stagedPath: String)
  private class DropSession(val id: Long, val dir: File, val createdAtMs: Long) {
    var done: Boolean = false
    var resolved: Boolean = false
    var cancelled: Boolean = false
    var activeStream: InputStream? = null
    var error: String? = null
    var items: List<DropItem> = emptyList()
    var skipped: List<String> = emptyList()
    var waiter: Invoke? = null
  }

  private var webView: WebView? = null
  private val dndExecutor = Executors.newFixedThreadPool(MAX_DROP_SESSIONS)
  private val cleanupExecutor = Executors.newSingleThreadExecutor()
  private val nextSessionId = AtomicLong(1L)
  private val dropSessions = LinkedHashMap<Long, DropSession>()
  private val dragGate = DndRules.DragEventGate()
  private var activeOwnDrag: DndRules.OwnDragToken? = null
  private var activeShadowCancel: (() -> Unit)? = null
  private var lastHoverX = Float.NaN
  private var lastHoverY = Float.NaN

  override fun load(webView: WebView) {
    this.webView = webView
    DndContentProvider.onOpenRequested = { token, key ->
      trigger("dnd-open-request", JSObject().put("token", token).put("key", key))
    }
    DndContentProvider.onOpenTimeout = { token, key ->
      trigger("dnd-open-cancel", JSObject().put("token", token).put("key", key).put("reason", "timeout"))
    }
    webView.post { installDropListener(webView) }
    val inbox = File(activity.cacheDir, DND_DIR)
    val outRoot = File(activity.cacheDir, DndContentProvider.DND_OUT_DIR)
    cleanupExecutor.execute {
      DndRules.cleanupStaleDirs(inbox, maxAgeMs = 0L)
      DndRules.cleanupStaleDirs(outRoot, maxAgeMs = 0L)
    }
  }

  @Suppress("OVERRIDE_DEPRECATION")
  override fun onDestroy() {
    DndContentProvider.onOpenRequested = null
    DndContentProvider.onOpenTimeout = null
    DndContentProvider.registry.failAll("アプリが終了しました")
    cancelActiveShadowAnimation()
    val sessions = synchronized(dropSessions) {
      val list = dropSessions.values.toList()
      dropSessions.clear()
      for (s in list) s.cancelled = true
      list
    }
    for (s in sessions) {
      s.waiter?.reject("取り消しました")
      s.waiter = null
      val stream = s.activeStream
      if (stream != null) {
        Thread { runCatching { stream.close() } }.start()
      }
    }
    cleanupExecutor.execute {
      for (s in sessions) s.dir.deleteRecursively()
    }
    dndExecutor.shutdown()
    cleanupExecutor.shutdown()
  }

  private fun installDropListener(target: WebView) {
    target.setOnDragListener { view, event ->
      val density = view.resources.displayMetrics.density
      when (event.action) {
        DragEvent.ACTION_DRAG_STARTED -> {
          val own = event.localState as? DndRules.OwnDragToken
          val desc = event.clipDescription
          val mimes = if (desc != null) {
            (0 until desc.mimeTypeCount).mapNotNull { desc.getMimeType(it) }
          } else {
            emptyList()
          }
          val decision = DndRules.classifyDragStart(own != null, event.localState != null, mimes)
          activeOwnDrag = if (decision == DndRules.DragDecision.OWN_DRAG) own else null
          lastHoverX = Float.NaN
          lastHoverY = Float.NaN
          dragGate.onStarted(decision)
        }
        DragEvent.ACTION_DRAG_ENTERED -> {
          val decision = dragGate.consume(isEnded = false)
          if (decision == DndRules.DragDecision.IGNORE_TO_WEBVIEW) return@setOnDragListener false
          // ENTERED coordinates are undefined on Android; wait for ACTION_DRAG_LOCATION.
          lastHoverX = Float.NaN
          lastHoverY = Float.NaN
          true
        }
        DragEvent.ACTION_DRAG_LOCATION -> {
          val decision = dragGate.consume(isEnded = false)
          if (decision == DndRules.DragDecision.IGNORE_TO_WEBVIEW) return@setOnDragListener false
          val cssX = DndRules.toCssPx(event.x, density)
          val cssY = DndRules.toCssPx(event.y, density)
          val own = if (decision == DndRules.DragDecision.OWN_DRAG) activeOwnDrag else null
          own?.recordRotation(currentDisplayRotation(view))
          own?.recordPosition(cssX, cssY)
          if (lastHoverX.isNaN() || abs(event.x - lastHoverX) >= HOVER_MIN_DELTA_PX || abs(event.y - lastHoverY) >= HOVER_MIN_DELTA_PX) {
            lastHoverX = event.x
            lastHoverY = event.y
            emitHover("over", cssX, cssY, own)
          }
          true
        }
        DragEvent.ACTION_DRAG_EXITED -> {
          val decision = dragGate.consume(isEnded = false)
          if (decision == DndRules.DragDecision.IGNORE_TO_WEBVIEW) return@setOnDragListener false
          lastHoverX = Float.NaN
          lastHoverY = Float.NaN
          val own = if (decision == DndRules.DragDecision.OWN_DRAG) activeOwnDrag else null
          own?.recordExit()
          emitHover("leave", null, null, own)
          true
        }
        DragEvent.ACTION_DRAG_ENDED -> {
          cancelActiveShadowAnimation()
          val decision = dragGate.consume(isEnded = true)
          val own = activeOwnDrag
          activeOwnDrag = null
          if (decision == DndRules.DragDecision.OWN_DRAG) {
            trigger(
              "dnd-drag-ended",
              JSObject()
                .put("dragId", own?.dragId ?: "")
                .put("accepted", event.result)
                .put("outside", own?.droppedOutside == true),
            )
          }
          if (decision == DndRules.DragDecision.IGNORE_TO_WEBVIEW) return@setOnDragListener false
          lastHoverX = Float.NaN
          lastHoverY = Float.NaN
          emitHover("leave", null, null, if (decision == DndRules.DragDecision.OWN_DRAG) own else null)
          true
        }
        DragEvent.ACTION_DROP -> {
          val decision = dragGate.consume(isEnded = false)
          if (decision == DndRules.DragDecision.IGNORE_TO_WEBVIEW) return@setOnDragListener false
          val cssX = DndRules.toCssPx(event.x, density)
          val cssY = DndRules.toCssPx(event.y, density)
          lastHoverX = Float.NaN
          lastHoverY = Float.NaN
          if (decision == DndRules.DragDecision.OWN_DRAG) {
            val own = (event.localState as? DndRules.OwnDragToken) ?: activeOwnDrag
            own?.recordRotation(currentDisplayRotation(view))
            own?.recordPosition(cssX, cssY)
            emitHover("leave", null, null, own)
            if (own != null && own.tryClaim()) {
              trigger(
                "dnd-own-drop",
                JSObject()
                  .put("dragId", own.dragId)
                  .put("x", cssX.toDouble())
                  .put("y", cssY.toDouble())
                  .put("moved", own.moved)
                  .put("rotated", own.rotated),
              )
            }
            return@setOnDragListener true
          }
          emitHover("leave", null, null, null)
          handleDrop(event, cssX, cssY)
        }
        else -> false
      }
    }
  }

  private fun emitHover(type: String, x: Float?, y: Float?, own: DndRules.OwnDragToken?) {
    val payload = JSObject().put("type", type)
    if (x != null && y != null) {
      payload.put("x", x.toDouble())
      payload.put("y", y.toDouble())
    }
    if (own != null) {
      payload.put("own", true)
      if (own.dragId.isNotEmpty()) payload.put("dragId", own.dragId)
    }
    trigger("dnd-hover", payload)
  }

  private fun resolveSession(invoke: Invoke, session: DropSession) {
    val err = session.error
    if (err != null) {
      invoke.reject(err)
      return
    }
    val entries = JSArray()
    for (item in session.items) {
      entries.put(
        JSObject()
          .put("rel", item.rel)
          .put("size", item.size)
          .put("stagedPath", item.stagedPath),
      )
    }
    val skipped = JSArray()
    for (s in session.skipped) skipped.put(s)
    invoke.resolve(JSObject().put("entries", entries).put("skipped", skipped))
  }

  private fun evictExpiredSessionsLocked(nowMs: Long): List<File> {
    val stale = ArrayList<File>()
    val iter = dropSessions.entries.iterator()
    while (iter.hasNext()) {
      val s = iter.next().value
      if (DndRules.shouldEvictSession(s.done, s.waiter != null, s.resolved, s.createdAtMs, nowMs, SESSION_TTL_MS)) {
        stale.add(s.dir)
        iter.remove()
      }
    }
    return stale
  }

  private fun handleDrop(event: DragEvent, cssX: Float, cssY: Float): Boolean {
    val clip = event.clipData ?: return false
    var sawUri = false
    val accepted = ArrayList<Uri>()
    val skipped = ArrayList<String>()
    for (i in 0 until clip.itemCount) {
      val uri = clip.getItemAt(i).uri ?: continue
      sawUri = true
      if (DndRules.isSafeIncomingUri(uri.scheme, uri.authority, uri.userInfo, activity.packageName)) {
        accepted.add(uri)
      } else {
        skipped.add("非対応の項目")
      }
    }
    if (!sawUri) return false
    if (accepted.isEmpty()) {
      trigger("dnd-drop", JSObject().put("error", "この項目は受け取れません").put("x", cssX.toDouble()).put("y", cssY.toDouble()))
      return true
    }
    if (accepted.size > DndRules.MAX_DROP_FILES) {
      trigger(
        "dnd-drop",
        JSObject()
          .put("error", "ファイルが多すぎます（${DndRules.MAX_DROP_FILES} 件まで）")
          .put("x", cssX.toDouble())
          .put("y", cssY.toDouble()),
      )
      return true
    }
    // L3: Reject when the sender did not grant temporary read permissions.
    val perms = try {
      activity.requestDragAndDropPermissions(event)
    } catch (_: Exception) {
      null
    }
    if (perms == null) {
      trigger("dnd-drop", JSObject().put("error", "この項目は受け取れません").put("x", cssX.toDouble()).put("y", cssY.toDouble()))
      return true
    }
    val nowMs = System.currentTimeMillis()
    val staleDirs: List<File>
    val session: DropSession? = synchronized(dropSessions) {
      staleDirs = evictExpiredSessionsLocked(nowMs)
      if (dropSessions.size >= MAX_DROP_SESSIONS) {
        null
      } else {
        val id = nextSessionId.getAndIncrement()
        val dir = File(File(activity.cacheDir, DND_DIR), id.toString())
        DropSession(id, dir, nowMs).also { dropSessions[id] = it }
      }
    }
    if (staleDirs.isNotEmpty()) {
      cleanupExecutor.execute { for (d in staleDirs) d.deleteRecursively() }
    }
    if (session == null) {
      perms.release()
      trigger("dnd-drop", JSObject().put("error", "ドロップが多すぎます。先に進行中の処理を終えてください").put("x", cssX.toDouble()).put("y", cssY.toDouble()))
      return true
    }

    // A2: Emit drop immediately with coordinates so JS locks the destination before copying finishes.
    trigger(
      "dnd-drop",
      JSObject()
        .put("id", session.id)
        .put("x", cssX.toDouble())
        .put("y", cssY.toDouble()),
    )

    dndExecutor.execute {
      val items = ArrayList<DropItem>()
      val usedNames = HashSet<String>()
      var totalCopied = 0L
      var lastFailure = "この項目は受け取れません"
      try {
        session.dir.mkdirs()
        val resolver = activity.contentResolver
        for ((index, uri) in accepted.withIndex()) {
          if (synchronized(dropSessions) { session.cancelled }) break
          val mime = try { resolver.getType(uri) } catch (_: Exception) { null }
          val fallbackExt = mime?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
          var rawName: String? = null
          var declaredSize = -1L
          try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
              if (c.moveToFirst()) {
                val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val si = c.getColumnIndex(OpenableColumns.SIZE)
                if (ni >= 0 && !c.isNull(ni)) rawName = c.getString(ni)
                if (si >= 0 && !c.isNull(si)) declaredSize = c.getLong(si)
              }
            }
          } catch (_: Exception) {
            // Fall back to URI segment or MIME extension below.
          }
          val baseName = DndRules.sanitizeFileName(rawName ?: uri.lastPathSegment, fallbackExt)
          val safeName = DndRules.uniqueFileName(baseName, usedNames)
          val freeBytes = (session.dir.usableSpace - DndRules.MIN_FREE_SPACE_BYTES).coerceAtLeast(0L)
          val remainingTotal = (DndRules.MAX_DROP_TOTAL_BYTES - totalCopied).coerceAtLeast(0L)
          val allowedBytes = minOf(freeBytes, remainingTotal)
          if (declaredSize > freeBytes) {
            lastFailure = "空き容量が足りません"
            skipped.add("$safeName（空き容量が足りません）")
            continue
          }
          if (declaredSize > remainingTotal) {
            lastFailure = "合計が大きすぎます"
            skipped.add("$safeName（合計が大きすぎます）")
            continue
          }
          val itemDir = File(session.dir, index.toString()).apply { mkdirs() }
          val outFile = File(itemDir, safeName)
          try {
            val size = resolver.openInputStream(uri)?.use { input ->
              synchronized(dropSessions) {
                if (session.cancelled) throw DndRules.DropCancelledException()
                session.activeStream = input
              }
              try {
                outFile.outputStream().buffered().use { output ->
                  val limitMsg = if (freeBytes <= remainingTotal) "空き容量が足りません" else "合計が大きすぎます"
                  DndRules.copyStreamBounded(
                    input,
                    output,
                    maxBytes = allowedBytes,
                    isCancelled = { synchronized(dropSessions) { session.cancelled } },
                    limitMessage = limitMsg,
                  )
                }
              } finally {
                synchronized(dropSessions) { session.activeStream = null }
              }
            } ?: throw IllegalStateException("openInputStream returned null")
            totalCopied += size
            items.add(DropItem(rel = safeName, size = size, stagedPath = outFile.absolutePath))
          } catch (ex: DndRules.DropCancelledException) {
            outFile.delete()
            itemDir.delete()
            break
          } catch (ex: DndRules.DropLimitException) {
            outFile.delete()
            itemDir.delete()
            lastFailure = ex.message ?: "大きすぎます"
            skipped.add("$safeName（$lastFailure）")
          } catch (ex: Exception) {
            outFile.delete()
            itemDir.delete()
            if (DndRules.isNoSpaceError(ex)) {
              lastFailure = "空き容量が足りません"
              skipped.add("$safeName（空き容量が足りません）")
            } else {
              skipped.add(safeName)
            }
          }
        }
      } finally {
        perms.release()
      }

      val waiterToFinish: Invoke?
      val shouldDelete: Boolean
      synchronized(dropSessions) {
        if (session.cancelled) {
          dropSessions.remove(session.id)
          waiterToFinish = session.waiter
          session.waiter = null
          shouldDelete = true
        } else if (items.isEmpty()) {
          session.done = true
          session.error = lastFailure
          dropSessions.remove(session.id)
          waiterToFinish = session.waiter
          session.waiter = null
          shouldDelete = true
        } else {
          session.done = true
          session.items = items
          session.skipped = skipped
          waiterToFinish = session.waiter
          session.waiter = null
          if (waiterToFinish != null) session.resolved = true
          shouldDelete = false
        }
      }
      if (shouldDelete) {
        session.dir.deleteRecursively()
        if (waiterToFinish != null) {
          val msg = if (session.cancelled) "取り消しました" else lastFailure
          activity.runOnUiThread { waiterToFinish.reject(msg) }
        }
      } else if (waiterToFinish != null) {
        activity.runOnUiThread { resolveSession(waiterToFinish, session) }
      }
    }
    return true
  }

  /**
   * Return staged entries for an Android drop session (called from JS).
   * Waits until native staging completes so JS can lock the destination at drop time.
   */
  @Command
  fun dndEntries(invoke: Invoke) {
    val args = invoke.parseArgs(DndSessionArgs::class.java)
    var oldWaiter: Invoke? = null
    val ready: DropSession?
    val rejectedMsg: String?
    synchronized(dropSessions) {
      val session = dropSessions[args.id]
      when {
        session == null -> {
          ready = null
          rejectedMsg = "このドロップは終わっています"
        }
        session.cancelled -> {
          ready = null
          rejectedMsg = "取り消しました"
        }
        session.done -> {
          session.resolved = true
          ready = session
          rejectedMsg = null
        }
        else -> {
          oldWaiter = session.waiter
          session.waiter = invoke
          ready = null
          rejectedMsg = null
        }
      }
    }
    oldWaiter?.reject("取り消しました")
    if (rejectedMsg != null) {
      invoke.reject(rejectedMsg)
      return
    }
    if (ready != null) {
      resolveSession(invoke, ready)
    }
  }

  /**
   * Release a drop session, cancelling in-flight staging and deleting cached files.
   */
  @Command
  fun dndRelease(invoke: Invoke) {
    val args = invoke.parseArgs(DndSessionArgs::class.java)
    val session: DropSession?
    val waiter: Invoke?
    val stream: InputStream?
    val deleteNow: Boolean
    synchronized(dropSessions) {
      session = dropSessions.remove(args.id)
      if (session != null) {
        session.cancelled = true
        waiter = session.waiter
        session.waiter = null
        stream = session.activeStream
        deleteNow = session.done
      } else {
        waiter = null
        stream = null
        deleteNow = false
      }
    }
    waiter?.reject("取り消しました")
    if (stream != null) {
      Thread { runCatching { stream.close() } }.start()
    }
    if (session != null && deleteNow) {
      cleanupExecutor.execute { session.dir.deleteRecursively() }
    }
    invoke.resolve()
  }

  /**
   * Only files can be handed to another app (a folder has no URI a receiver could read).
   * A drag without any file therefore stays inside this app: without DRAG_FLAG_GLOBAL no other app sees it.
   */
  private fun outgoingClip(label: String, uris: List<Uri>, mimes: List<String>): Pair<ClipData, Int> {
    if (uris.isEmpty()) {
      val desc = ClipDescription(label, arrayOf(DndRules.MIME_FOLDER_ONLY))
      return ClipData(desc, ClipData.Item("")) to View.DRAG_FLAG_OPAQUE
    }
    val clip = ClipData(ClipDescription(label, DndRules.outgoingMimeTypesFor(mimes)), ClipData.Item(uris[0]))
    for (i in 1 until uris.size) clip.addItem(ClipData.Item(uris[i]))
    return clip to (View.DRAG_FLAG_GLOBAL or View.DRAG_FLAG_GLOBAL_URI_READ or View.DRAG_FLAG_OPAQUE)
  }

  /**
   * Start a read-only drag for selected local files and folders: files are handed to other apps,
   * folders only move or copy inside this app.
   * Only called from Rust (fs_drag_out); not exposed to WebView permissions.
   */
  @Command
  fun startDrag(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(StartDragArgs::class.java)
      val paths = args.paths ?: emptyList()
      if (paths.isEmpty()) {
        invoke.reject("ドラッグするファイルがありません")
        return
      }
      val uris = ArrayList<Uri>(paths.size)
      val mimes = ArrayList<String>(paths.size)
      var firstName = ""
      var firstIsDir = false
      var hasFolder = false
      for (path in paths) {
        val file = File(path)
        val isDir = file.isDirectory
        if (!isDir && !file.isFile) {
          invoke.reject("この項目はドラッグできません")
          return
        }
        if (firstName.isEmpty()) {
          firstName = file.name
          firstIsDir = isDir
        }
        if (isDir) {
          hasFolder = true
          continue
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
        uris.add(uri)
        val mime = activity.contentResolver.getType(uri)
          ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
          ?: "*/*"
        mimes.add(mime)
      }
      val count = paths.size
      val label = DragShadowSpec.formatLabel(firstName, count, hasFolder)
      val fileKind = DragShadowSpec.classifyFileKind(firstName, if (firstIsDir) null else mimes.firstOrNull(), firstIsDir)
      val (clipData, flags) = outgoingClip(label, uris, mimes)
      val styleArg = args.shadowStyle
      activity.runOnUiThread {
        try {
          cancelActiveShadowAnimation()
          val view = webView ?: activity.window.decorView
          val shadowStyle = resolveShadowStyle(view, styleArg)
          val image = decodeCardImage(view, styleArg)
          val shadow = FileCardDragShadowBuilder(
            host = view,
            rawLabel = label,
            kind = fileKind,
            count = count,
            cardStyle = shadowStyle,
            animationsEnabled = FileCardDragShadowBuilder.areAnimationsEnabled(view),
            image = image,
          )
          val token = DndRules.OwnDragToken(args.dragId ?: "", currentDisplayRotation(view))
          val started = view.startDragAndDrop(clipData, shadow, token, flags)
          if (started) {
            activeShadowCancel = shadow.startEntranceAnimation(view)
            emitShadowMetrics(view, styleArg, shadow, image != null)
            invoke.resolve()
          } else {
            invoke.reject("ドラッグを開始できませんでした")
          }
        } catch (e: Exception) {
          invoke.reject("ドラッグを開始できませんでした: ${e.message}")
        }
      }
    } catch (e: Exception) {
      invoke.reject("ドラッグを開始できませんでした: ${e.message}")
    }
  }

  /**
   * Start a deferred cross-app drag immediately without waiting for network downloads.
   * ClipData holds unguessable DndContentProvider URIs; downloads only run when an external
   * receiver calls openFile(). Dropping inside the same app never calls openFile().
   */
  @Command
  fun startDeferredDrag(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(StartDeferredDragArgs::class.java)
      val items = args.items ?: emptyList()
      if (items.isEmpty()) {
        invoke.reject("ドラッグするファイルがありません")
        return
      }
      val tokens = ArrayList<String>(items.size)
      val uris = ArrayList<Uri>(items.size)
      val mimes = ArrayList<String>(items.size)
      var firstName = ""
      var firstIsDir = false
      var hasFolder = false
      for (item in items) {
        if (firstName.isEmpty()) {
          firstName = DndRules.sanitizeFileName(item.name)
          firstIsDir = item.dir
        }
        if (item.dir) {
          hasFolder = true
          continue
        }
        val key = item.key?.takeIf { it.isNotBlank() } ?: run {
          DndContentProvider.registry.removeTokens(tokens)
          invoke.reject("ドラッグする項目が不正です")
          return
        }
        val safeName = DndRules.sanitizeFileName(item.name)
        val mime = item.mime?.trim()?.takeIf { it.isNotEmpty() && !it.endsWith("/*") }
          ?: safeName.substringAfterLast('.', "").lowercase().takeIf { it.isNotEmpty() }
            ?.let { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) }
          ?: "application/octet-stream"
        val tok = DndContentProvider.registry.register(key = key, rawName = safeName, rawMime = mime, size = item.size)
        tokens.add(tok)
        uris.add(DndContentProvider.uriFor(activity.packageName, tok))
        mimes.add(mime)
      }
      val count = items.size
      val label = DragShadowSpec.formatLabel(firstName, count, hasFolder)
      val fileKind = DragShadowSpec.classifyFileKind(firstName, if (firstIsDir) null else mimes.firstOrNull(), firstIsDir)
      val (clipData, flags) = outgoingClip(label, uris, mimes)
      val styleArg = args.shadowStyle
      activity.runOnUiThread {
        try {
          cancelActiveShadowAnimation()
          val view = webView ?: activity.window.decorView
          val tokenObj = DndRules.OwnDragToken(args.dragId ?: "", currentDisplayRotation(view))
          val shadowStyle = resolveShadowStyle(view, styleArg)
          val image = decodeCardImage(view, styleArg)
          val shadow = FileCardDragShadowBuilder(
            host = view,
            rawLabel = label,
            kind = fileKind,
            count = count,
            cardStyle = shadowStyle,
            animationsEnabled = FileCardDragShadowBuilder.areAnimationsEnabled(view),
            image = image,
          )
          val started = view.startDragAndDrop(clipData, shadow, tokenObj, flags)
          if (started) {
            activeShadowCancel = shadow.startEntranceAnimation(view)
            emitShadowMetrics(view, styleArg, shadow, image != null)
            val arr = JSArray()
            for (t in tokens) arr.put(t)
            invoke.resolve(JSObject().put("tokens", arr))
          } else {
            DndContentProvider.registry.removeTokens(tokens)
            invoke.reject("ドラッグを開始できませんでした")
          }
        } catch (e: Exception) {
          DndContentProvider.registry.removeTokens(tokens)
          invoke.reject("ドラッグを開始できませんでした: ${e.message}")
        }
      }
    } catch (e: Exception) {
      invoke.reject("ドラッグを開始できませんでした: ${e.message}")
    }
  }

  /**
   * Complete a pending DndContentProvider openFile() request with a downloaded file inside
   * cacheDir/dnd-out/, or with an error message to fail the binder waiter cleanly.
   */
  @Command
  fun provideDndFile(invoke: Invoke) {
    val args = invoke.parseArgs(ProvideDndFileArgs::class.java)
    val rootCanonical = try {
      File(activity.cacheDir, DndContentProvider.DND_OUT_DIR).canonicalPath
    } catch (_: Exception) {
      ""
    }
    val file = args.path?.takeIf { it.isNotBlank() }?.let { File(it) }
    val ok = DndContentProvider.registry.provide(args.token, file, rootCanonical, args.error)
    invoke.resolve(JSObject().put("ok", ok))
  }

  private fun currentDisplayRotation(view: View): Int? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      activity.display?.rotation ?: view.display?.rotation
    } else {
      view.display?.rotation
    }

  private fun cancelActiveShadowAnimation() {
    val cancel = activeShadowCancel
    activeShadowCancel = null
    if (cancel != null) {
      activity.runOnUiThread { runCatching { cancel() } }
    }
  }

  /** The WebView records these numbers in the diagnostic log. A failure here must not fail the drag. */
  private fun emitShadowMetrics(view: View, arg: DragShadowStyleArg?, shadow: View.DragShadowBuilder, usedImage: Boolean) {
    runCatching {
      val payload = JSObject()
      for ((name, value) in shadowDiagnostics(view, arg, shadow, usedImage)) payload.put(name, value)
      trigger("dnd-shadow-metrics", payload)
    }
  }

  private fun resolveShadowStyle(view: View, arg: DragShadowStyleArg?): DragShadowSpec.Style =
    DragShadowSpec.resolveStyle(
      dark = FileCardDragShadowBuilder.isDarkTheme(view),
      bg = arg?.bg,
      surface2 = arg?.surface2,
      border = arg?.border,
      text = arg?.text,
      textMuted = arg?.textMuted,
      accent = arg?.accent,
      accentSoft = arg?.accentSoft,
      shadow = arg?.shadow,
      widthDp = arg?.widthDp,
      heightDp = arg?.heightDp,
      offsetYDp = arg?.offsetYDp,
      radiusDp = arg?.radiusDp,
      padXDp = arg?.padXDp,
      gapDp = arg?.gapDp,
      textSizeDp = arg?.textSizeDp,
      borderWidthDp = arg?.borderWidthDp,
      stackOffsetDp = arg?.stackOffsetDp,
      iconTileSizeDp = arg?.iconTileSizeDp,
      iconTileRadiusDp = arg?.iconTileRadiusDp,
      iconSizeDp = arg?.iconSizeDp,
      shadowPadDp = arg?.shadowPadDp,
      shadowSpreadDp = arg?.shadowSpreadDp,
      shadowOffsetYDp = arg?.shadowOffsetYDp,
      grabMs = arg?.grabMs,
      animStartScale = arg?.animStartScale,
      animPopScale = arg?.animPopScale,
      animTotalRatio = arg?.animTotalRatio,
      animStartStop = arg?.animStartStop,
      animPopStop = arg?.animPopStop,
      grabXDp = arg?.cardGrabXDp,
    )

  private val legacyPermissions = arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE, android.Manifest.permission.WRITE_EXTERNAL_STORAGE)

  private fun granted(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      legacyPermissions.all { ContextCompat.checkSelfPermission(activity, it) == PackageManager.PERMISSION_GRANTED }
    }

  /** ファイル操作の始まり（active）と終わり。前景サービスを動かす。Rust からだけ呼ぶ */
  @Command
  fun fileOperations(invoke: Invoke) {
    val args = invoke.parseArgs(FileOperationsArgs::class.java)
    FileOperationService.set(activity.applicationContext, args.active)
    invoke.resolve()
  }

  /** バッテリー セーバーがオンか。Rust（ネットワークの場所のインデックス）からだけ呼ぶ */
  @Command
  fun powerSaving(invoke: Invoke) {
    val power = activity.getSystemService(Context.POWER_SERVICE) as PowerManager
    val ret = JSObject()
    ret.put("saving", power.isPowerSaveMode)
    invoke.resolve(ret)
  }

  @Command
  fun check(invoke: Invoke) {
    val ret = JSObject()
    ret.put("granted", granted())
    invoke.resolve(ret)
  }

  /**
   * ファイルを、他のアプリで開く（FileProvider の content:// で渡す）。種類は拡張子から決める。
   * APK は、インストーラーを選ぶ画面を出す。Rust（fs_open）からだけ呼ぶ
   */
  @Command
  fun openFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(OpenFileArgs::class.java)
      val file = File(args.path)
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
      val ext = file.extension.lowercase()
      val apk = ext == "apk"
      val mime = if (apk) "application/vnd.android.package-archive" else MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
      val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      activity.startActivity(if (apk) Intent.createChooser(view, null) else view)
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("開けませんでした: ${e.message}")
    }
  }

  /** Android Keystore の鍵（無ければ作る）。鍵はデバイスの外へ出ない（エクスポートできない） */
  private fun boxKey(): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(
      KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build(),
    )
    return gen.generateKey()
  }

  private fun secretDir(): File = File(activity.filesDir, SECRET_DIR).apply { mkdirs() }

  private fun secretFile(id: String): File = File(secretDir(), SecretBox.fileName(id))

  @Command
  fun secretGet(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SecretArgs::class.java)
      val file = secretFile(args.id)
      val ret = JSObject()
      if (!file.exists()) {
        ret.put("found", false)
      } else {
        ret.put("found", true)
        ret.put("value", SecretBox(boxKey()).open(args.id, file.readBytes()))
      }
      invoke.resolve(ret)
    } catch (e: Exception) {
      invoke.reject("資格情報を読めません")
    }
  }

  @Command
  fun secretSet(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SecretArgs::class.java)
      val value = args.value ?: throw IllegalArgumentException("値がありません")
      val blob = SecretBox(boxKey()).seal(args.id, value)
      // 書きかけを残さない: 一時の名前へ書いてから付け替える
      val file = secretFile(args.id)
      val tmp = File(file.parentFile, file.name + ".tmp")
      tmp.writeBytes(blob)
      if (!tmp.renameTo(file)) {
        tmp.delete()
        throw IllegalStateException("保存できません")
      }
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("資格情報を保存できません")
    }
  }

  @Command
  fun secretDelete(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SecretArgs::class.java)
      secretFile(args.id).delete()
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("資格情報を削除できません")
    }
  }
}
