package dev.fixplor.storage

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Point
import android.graphics.RectF
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.OpenableColumns
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.text.TextPaint
import android.text.TextUtils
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
import java.security.KeyStore
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

@InvokeArg
class OpenFileArgs {
  lateinit var path: String
}

@InvokeArg
class ShareLogArgs {
  lateinit var text: String
}

@InvokeArg
class SecretArgs {
  lateinit var id: String
  var value: String? = null
}

@InvokeArg
class StartDragArgs {
  var paths: List<String>? = null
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
    private const val HOVER_MIN_DELTA_PX = 4f
    private val DRAG_OUT_MARKER = Any()
  }

  private data class DropItem(val rel: String, val size: Long, val stagedPath: String)
  private data class DropSession(val dir: File, val items: List<DropItem>, val skipped: List<String>)

  private var webView: WebView? = null
  private val dndExecutor = Executors.newSingleThreadExecutor()
  private val nextSessionId = AtomicLong(1L)
  private val dropSessions = LinkedHashMap<Long, DropSession>()
  private var inFlightDrops = 0
  private var lastHoverX = Float.NaN
  private var lastHoverY = Float.NaN

  override fun load(webView: WebView) {
    this.webView = webView
    webView.post { installDropListener(webView) }
    val inbox = File(activity.cacheDir, DND_DIR)
    dndExecutor.execute { DndRules.cleanupStaleDirs(inbox, maxAgeMs = 0L) }
  }

  @Suppress("OVERRIDE_DEPRECATION")
  override fun onDestroy() {
    val dirs = synchronized(dropSessions) {
      val list = dropSessions.values.map { it.dir }
      dropSessions.clear()
      list
    }
    dndExecutor.execute {
      for (dir in dirs) dir.deleteRecursively()
    }
    dndExecutor.shutdown()
  }

  private fun installDropListener(target: WebView) {
    target.setOnDragListener { view, event ->
      val density = view.resources.displayMetrics.density
      when (event.action) {
        DragEvent.ACTION_DRAG_STARTED -> {
          val desc = event.clipDescription
          val mimes = if (desc != null) {
            (0 until desc.mimeTypeCount).mapNotNull { desc.getMimeType(it) }
          } else {
            emptyList()
          }
          !DndRules.shouldIgnoreDragStart(event.localState != null, mimes)
        }
        DragEvent.ACTION_DRAG_ENTERED -> {
          lastHoverX = event.x
          lastHoverY = event.y
          emitHover("enter", DndRules.toCssPx(event.x, density), DndRules.toCssPx(event.y, density))
          true
        }
        DragEvent.ACTION_DRAG_LOCATION -> {
          val dx = kotlin.math.abs(event.x - lastHoverX)
          val dy = kotlin.math.abs(event.y - lastHoverY)
          if (lastHoverX.isNaN() || dx >= HOVER_MIN_DELTA_PX || dy >= HOVER_MIN_DELTA_PX) {
            lastHoverX = event.x
            lastHoverY = event.y
            emitHover("over", DndRules.toCssPx(event.x, density), DndRules.toCssPx(event.y, density))
          }
          true
        }
        DragEvent.ACTION_DRAG_EXITED, DragEvent.ACTION_DRAG_ENDED -> {
          lastHoverX = Float.NaN
          lastHoverY = Float.NaN
          emitHover("leave", null, null)
          true
        }
        DragEvent.ACTION_DROP -> {
          val cssX = DndRules.toCssPx(event.x, density)
          val cssY = DndRules.toCssPx(event.y, density)
          lastHoverX = Float.NaN
          lastHoverY = Float.NaN
          emitHover("leave", null, null)
          handleDrop(event, cssX, cssY)
        }
        else -> false
      }
    }
  }

  private fun emitHover(type: String, x: Float?, y: Float?) {
    val payload = JSObject().put("type", type)
    if (x != null && y != null) {
      payload.put("x", x.toDouble())
      payload.put("y", y.toDouble())
    }
    trigger("dnd-hover", payload)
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
    val tooMany = synchronized(dropSessions) {
      if (dropSessions.size + inFlightDrops >= MAX_DROP_SESSIONS) {
        true
      } else {
        inFlightDrops++
        false
      }
    }
    if (tooMany) {
      trigger("dnd-drop", JSObject().put("error", "ドロップが多すぎます。先に進行中の処理を終えてください").put("x", cssX.toDouble()).put("y", cssY.toDouble()))
      return true
    }
    val perms = try {
      activity.requestDragAndDropPermissions(event)
    } catch (_: Exception) {
      synchronized(dropSessions) { inFlightDrops-- }
      trigger("dnd-drop", JSObject().put("error", "この項目は受け取れません").put("x", cssX.toDouble()).put("y", cssY.toDouble()))
      return true
    }
    val sessionId = nextSessionId.getAndIncrement()
    dndExecutor.execute {
      val sessionDir = File(File(activity.cacheDir, DND_DIR), sessionId.toString())
      val items = ArrayList<DropItem>()
      try {
        sessionDir.mkdirs()
        val resolver = activity.contentResolver
        for ((index, uri) in accepted.withIndex()) {
          val mime = try { resolver.getType(uri) } catch (_: Exception) { null }
          val fallbackExt = mime?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
          var rawName: String? = null
          try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
              if (c.moveToFirst()) {
                val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (ni >= 0 && !c.isNull(ni)) rawName = c.getString(ni)
              }
            }
          } catch (_: Exception) {
            // Fall back to URI segment or MIME extension below.
          }
          val safeName = DndRules.sanitizeFileName(rawName ?: uri.lastPathSegment, fallbackExt)
          val itemDir = File(sessionDir, index.toString()).apply { mkdirs() }
          val outFile = File(itemDir, safeName)
          try {
            val size = resolver.openInputStream(uri)?.use { input ->
              outFile.outputStream().buffered().use { output ->
                DndRules.copyStream(input, output)
              }
            } ?: throw IllegalStateException("openInputStream returned null")
            items.add(DropItem(rel = safeName, size = size, stagedPath = outFile.absolutePath))
          } catch (_: Exception) {
            outFile.delete()
            itemDir.delete()
            skipped.add(safeName)
          }
        }
      } finally {
        perms?.release()
      }
      if (items.isEmpty()) {
        synchronized(dropSessions) { inFlightDrops-- }
        sessionDir.deleteRecursively()
        activity.runOnUiThread {
          trigger("dnd-drop", JSObject().put("error", "この項目は受け取れません").put("x", cssX.toDouble()).put("y", cssY.toDouble()))
        }
        return@execute
      }
      synchronized(dropSessions) {
        inFlightDrops--
        dropSessions[sessionId] = DropSession(sessionDir, items, skipped)
      }
      activity.runOnUiThread {
        trigger(
          "dnd-drop",
          JSObject()
            .put("id", sessionId)
            .put("x", cssX.toDouble())
            .put("y", cssY.toDouble()),
        )
      }
    }
    return true
  }

  /**
   * Return staged entries for an Android drop session (called from JS).
   */
  @Command
  fun dndEntries(invoke: Invoke) {
    val args = invoke.parseArgs(DndSessionArgs::class.java)
    val session = synchronized(dropSessions) { dropSessions[args.id] }
    if (session == null) {
      invoke.reject("このドロップは終わっています")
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

  /**
   * Release a drop session and delete its staged cache files.
   */
  @Command
  fun dndRelease(invoke: Invoke) {
    val args = invoke.parseArgs(DndSessionArgs::class.java)
    val session = synchronized(dropSessions) { dropSessions.remove(args.id) }
    if (session != null) {
      dndExecutor.execute { session.dir.deleteRecursively() }
    }
    invoke.resolve()
  }

  /**
   * Start a read-only global cross-app drag for selected local files.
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
      for (path in paths) {
        val file = File(path)
        if (!file.exists() || !file.isFile) {
          invoke.reject("ファイル以外はドラッグできません")
          return
        }
        if (firstName.isEmpty()) firstName = file.name
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
        uris.add(uri)
        val mime = activity.contentResolver.getType(uri)
          ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
          ?: "*/*"
        mimes.add(mime)
      }
      val label = if (uris.size == 1) firstName else "${uris.size} 件"
      val desc = ClipDescription(label, DndRules.mimeTypesFor(mimes))
      val clipData = ClipData(desc, ClipData.Item(uris[0]))
      for (i in 1 until uris.size) {
        clipData.addItem(ClipData.Item(uris[i]))
      }
      activity.runOnUiThread {
        try {
          val view = webView ?: activity.window.decorView
          val shadow = LabelDragShadowBuilder(view, label)
          val flags = View.DRAG_FLAG_GLOBAL or View.DRAG_FLAG_GLOBAL_URI_READ
          val started = view.startDragAndDrop(clipData, shadow, DRAG_OUT_MARKER, flags)
          if (started) invoke.resolve()
          else invoke.reject("ドラッグを開始できませんでした")
        } catch (e: Exception) {
          invoke.reject("ドラッグを開始できませんでした: ${e.message}")
        }
      }
    } catch (e: Exception) {
      invoke.reject("ドラッグを開始できませんでした: ${e.message}")
    }
  }

  private class LabelDragShadowBuilder(private val host: View, private val label: String) : View.DragShadowBuilder(host) {
    private val density = host.resources.displayMetrics.density
    private val textPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      textSize = 14f * density
    }
    private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.argb(220, 32, 36, 44)
    }
    private val maxTextWidth = 220f * density
    private val padX = 14f * density
    private val padY = 8f * density
    private val display = TextUtils.ellipsize(label, textPaint, maxTextWidth, TextUtils.TruncateAt.END).toString()
    private val shadowWidth = (textPaint.measureText(display) + padX * 2f).toInt().coerceAtLeast(1)
    private val shadowHeight = (textPaint.fontMetrics.let { it.descent - it.ascent } + padY * 2f).toInt().coerceAtLeast(1)

    override fun onProvideShadowMetrics(outShadowSize: Point, outShadowTouchPoint: Point) {
      outShadowSize.set(shadowWidth, shadowHeight)
      outShadowTouchPoint.set(shadowWidth / 2, shadowHeight / 2)
    }

    override fun onDrawShadow(canvas: Canvas) {
      val radius = shadowHeight / 2f
      canvas.drawRoundRect(RectF(0f, 0f, shadowWidth.toFloat(), shadowHeight.toFloat()), radius, radius, bgPaint)
      val baseline = padY - textPaint.fontMetrics.ascent
      canvas.drawText(display, padX, baseline, textPaint)
    }
  }

  private val legacyPermissions = arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE, android.Manifest.permission.WRITE_EXTERNAL_STORAGE)

  private fun granted(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      legacyPermissions.all { ContextCompat.checkSelfPermission(activity, it) == PackageManager.PERMISSION_GRANTED }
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

  /** 診断ログだけをキャッシュに書いて共有する（Rust からだけ呼ぶ）。 */
  @Command
  fun shareLog(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ShareLogArgs::class.java)
      val dir = File(activity.cacheDir, "diagnostics-export").apply { mkdirs() }
      val file = File.createTempFile("fixplor-log-${System.currentTimeMillis()}-", ".txt", dir)
      file.writeText(args.text)
      // 共有先が読み終わっていないこともあるので、直近の書き出しは残す。
      dir.listFiles()?.filter { it != file }?.sortedByDescending { it.lastModified() }?.drop(3)?.forEach { it.delete() }
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
      val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newRawUri(file.name, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.startActivity(Intent.createChooser(send, "診断ログを共有"))
      invoke.resolve()
    } catch (_: Exception) {
      invoke.reject("ログを共有できませんでした")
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
      invoke.reject("資格情報を消せません")
    }
  }
}
