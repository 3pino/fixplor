package dev.fixplor.storage

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Point
import android.graphics.RectF
import android.os.Build
import android.provider.Settings
import android.text.TextPaint
import android.util.Base64
import android.view.View
import android.view.animation.LinearInterpolator
import kotlin.math.roundToInt

/** A card image rendered by the WebView, and where it goes in physical pixels. */
internal class CardImage(val bitmap: Bitmap, val placement: DragShadowSpec.ImagePlacement)

private const val MAX_CARD_PNG_CHARS = 4_000_000

/** Decode the card image sent by JS. Null when it is missing or unusable; the caller then draws the card itself. */
internal fun decodeCardImage(view: View, arg: DragShadowStyleArg?): CardImage? {
  if (arg == null) return null
  val png = arg.cardPng?.takeIf { it.isNotEmpty() && it.length <= MAX_CARD_PNG_CHARS } ?: return null
  return try {
    val bytes = Base64.decode(png, Base64.DEFAULT)
    val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return null
    DragShadowSpec.placeCardImage(
      imageWidth = bitmap.width,
      imageHeight = bitmap.height,
      imageScale = arg.cardScale,
      viewWidthPx = view.width,
      viewportWidthCss = arg.viewportWidthCss,
      hotXCss = arg.cardHotXCss,
      hotYCss = arg.cardHotYCss,
    )?.let { CardImage(bitmap, it) }
  } catch (_: Exception) {
    null
  }
}

/**
 * Numbers for the diagnostic log, to find on a real device why a card would not match the list row.
 * Fixed names and integers only (ratios are x1000, CSS px sizes of text and icons x100).
 */
internal fun shadowDiagnostics(
  view: View,
  arg: DragShadowStyleArg?,
  shadow: View.DragShadowBuilder,
  usedImage: Boolean,
): Map<String, Int> {
  val size = Point()
  shadow.onProvideShadowMetrics(size, Point())
  fun scaled(value: Float?, factor: Int): Int = value?.takeIf { it.isFinite() && it > 0f }?.let { (it * factor).roundToInt() } ?: 0
  return linkedMapOf(
    "sdk" to Build.VERSION.SDK_INT,
    "density" to scaled(view.resources.displayMetrics.density, 1000),
    "font-scale" to scaled(view.resources.configuration.fontScale, 1000),
    "view-width" to view.width,
    "viewport-width" to scaled(arg?.viewportWidthCss, 100),
    "dpr" to scaled(arg?.devicePixelRatio, 1000),
    "text-zoom" to scaled(arg?.textZoom, 1000),
    "row-text" to scaled(arg?.rowTextSizeCss, 100),
    "row-text-ratio" to scaled(arg?.rowTextRatio, 1000),
    "row-icon" to scaled(arg?.rowIconSizeCss, 100),
    "card-width" to scaled(arg?.cardWidthCss, 1),
    "card-height" to scaled(arg?.cardHeightCss, 1),
    "shadow-width" to size.x,
    "shadow-height" to size.y,
    "image" to (if (usedImage) 1 else 0),
  )
}

/**
 * Custom Android DragShadowBuilder showing a file card centered at the finger.
 * Normally the card is the image the WebView rendered ([image]); the same image is shown in the
 * WebView after the drop, so size and look do not change. Without an image, the card is drawn here
 * from the values passed by JS (dragShadowStyle.ts), so drag.css stays the single source of truth.
 * Delays fade-in while WebView row flyers converge, then pops in via updateDragShadow unless
 * OS animator duration scale is disabled.
 */
internal class FileCardDragShadowBuilder(
  host: View,
  rawLabel: String,
  private val kind: DragShadowSpec.FileKind,
  private val count: Int,
  private val cardStyle: DragShadowSpec.Style,
  private val animationsEnabled: Boolean,
  private val image: CardImage? = null,
) : View.DragShadowBuilder(host) {
  private val imagePaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
  private val density = host.resources.displayMetrics.density.takeIf { it > 0f && it.isFinite() } ?: 1f
  private val screenWidthDp = host.resources.displayMetrics.widthPixels / density
  private val textPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    color = cardStyle.text
    textSize = cardStyle.textSizeDp * density
  }
  private val cardPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = cardStyle.bg
    style = Paint.Style.FILL
  }
  private val stackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = cardStyle.surface2
    style = Paint.Style.FILL
  }
  private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = cardStyle.border
    style = Paint.Style.STROKE
    strokeWidth = cardStyle.borderWidthDp * density
  }
  private val shadowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val tilePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = cardStyle.accentSoft
    style = Paint.Style.FILL
  }
  private val iconPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = cardStyle.accent
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val iconPath = Path()

  private val chromeWidthDp = cardStyle.padXDp * 2f + cardStyle.iconTileSizeDp + cardStyle.gapDp
  private val metrics = DragShadowSpec.computeMetrics(
    screenWidthDp = screenWidthDp,
    style = cardStyle,
  )
  private val shadowWidthPx = (metrics.shadowWidthDp * density).roundToInt().coerceAtLeast(1)
  private val shadowHeightPx = (metrics.shadowHeightDp * density).roundToInt().coerceAtLeast(1)
  private val touchXPx = (metrics.touchXDp * density).roundToInt().coerceIn(0, shadowWidthPx)
  private val touchYPx = (metrics.touchYDp * density).roundToInt().coerceIn(0, shadowHeightPx)

  private val maxTextWidthPx = ((metrics.cardWidthDp - chromeWidthDp).coerceAtLeast(16f)) * density
  private val displayLabel = DragShadowSpec.middleTruncatePreservingExt(rawLabel, maxTextWidthPx) {
    textPaint.measureText(it)
  }

  @Volatile
  private var progress: Float = if (animationsEnabled && cardStyle.animTotalDurationMs > 0L) 0f else 1f

  override fun onProvideShadowMetrics(outShadowSize: Point, outShadowTouchPoint: Point) {
    val placement = image?.placement
    if (placement != null) {
      outShadowSize.set(placement.widthPx, placement.heightPx)
      outShadowTouchPoint.set(placement.touchXPx, placement.touchYPx)
      return
    }
    outShadowSize.set(shadowWidthPx, shadowHeightPx)
    outShadowTouchPoint.set(touchXPx, touchYPx)
  }

  override fun onDrawShadow(canvas: Canvas) {
    val frame = DragShadowSpec.animFrame(progress, cardStyle)
    if (frame.alpha <= 0.001f) return
    if (image != null) {
      drawImage(canvas, image, frame)
      return
    }

    val left = metrics.cardLeftDp * density
    val top = metrics.cardTopDp * density
    val right = left + metrics.cardWidthDp * density
    val bottom = top + metrics.cardHeightDp * density
    val radius = cardStyle.radiusDp * density
    val centerX = (left + right) / 2f
    val centerY = (top + bottom) / 2f

    val cardSave = canvas.save()
    canvas.scale(frame.scale, frame.scale, centerX, centerY)
    val layerSave = if (frame.alpha < 0.999f) {
      val a = (frame.alpha * 255f).roundToInt().coerceIn(0, 255)
      canvas.saveLayerAlpha(0f, 0f, shadowWidthPx.toFloat(), shadowHeightPx.toFloat(), a)
    } else {
      -1
    }

    drawSoftShadow(canvas, left, top, right, bottom, radius)

    if (count > 1) {
      val off = cardStyle.stackOffsetDp * density
      val stackRect = RectF(left + off, top + off, right + off, bottom + off)
      canvas.drawRoundRect(stackRect, radius, radius, stackPaint)
      canvas.drawRoundRect(stackRect, radius, radius, borderPaint)
    }

    val cardRect = RectF(left, top, right, bottom)
    canvas.drawRoundRect(cardRect, radius, radius, cardPaint)
    canvas.drawRoundRect(cardRect, radius, radius, borderPaint)

    val tileSize = cardStyle.iconTileSizeDp * density
    val tileLeft = left + cardStyle.padXDp * density
    val tileTop = top + (bottom - top - tileSize) / 2f
    val tileRect = RectF(tileLeft, tileTop, tileLeft + tileSize, tileTop + tileSize)
    val tileRadius = cardStyle.iconTileRadiusDp * density
    canvas.drawRoundRect(tileRect, tileRadius, tileRadius, tilePaint)

    drawFileIcon(canvas, tileRect.centerX(), tileRect.centerY(), cardStyle.iconSizeDp * density)

    val textX = tileRect.right + cardStyle.gapDp * density
    val fm = textPaint.fontMetrics
    val baseline = (top + bottom - fm.ascent - fm.descent) / 2f
    canvas.drawText(displayLabel, textX, baseline, textPaint)

    if (layerSave >= 0) canvas.restoreToCount(layerSave)
    canvas.restoreToCount(cardSave)
  }

  private fun drawImage(canvas: Canvas, image: CardImage, frame: DragShadowSpec.AnimFrame) {
    val placement = image.placement
    val save = canvas.save()
    canvas.scale(frame.scale, frame.scale, placement.touchXPx.toFloat(), placement.touchYPx.toFloat())
    imagePaint.alpha = (frame.alpha * 255f).roundToInt().coerceIn(0, 255)
    val target = RectF(0f, 0f, placement.widthPx.toFloat(), placement.heightPx.toFloat())
    canvas.drawBitmap(image.bitmap, null, target, imagePaint)
    canvas.restoreToCount(save)
  }

  private fun drawSoftShadow(
    canvas: Canvas,
    left: Float,
    top: Float,
    right: Float,
    bottom: Float,
    radius: Float,
  ) {
    val baseAlpha = (cardStyle.shadow ushr 24) and 0xFF
    val rgb = cardStyle.shadow and 0x00FFFFFF
    val maxSpread = cardStyle.shadowSpreadDp
    val maxOffsetY = cardStyle.shadowOffsetYDp
    val layers = arrayOf(
      Triple(maxSpread, maxOffsetY, 0.25f),
      Triple(maxSpread * 0.6f, maxOffsetY * 0.625f, 0.40f),
      Triple(maxSpread * 0.3f, maxOffsetY * 0.25f, 0.50f),
    )
    for ((spreadDp, offsetYDp, weight) in layers) {
      val s = spreadDp * density
      val oy = offsetYDp * density
      val a = (baseAlpha * weight).roundToInt().coerceIn(0, 255)
      shadowPaint.color = (a shl 24) or rgb
      canvas.drawRoundRect(RectF(left - s, top + oy - s * 0.4f, right + s, bottom + oy + s), radius + s, radius + s, shadowPaint)
    }
  }

  /**
   * Draw a crisp Lucide-style 24x24 (stroke-width 2) vector icon centered at (cx, cy).
   */
  private fun drawFileIcon(canvas: Canvas, cx: Float, cy: Float, sizePx: Float) {
    val scale = sizePx / 24f
    val save = canvas.save()
    canvas.translate(cx - sizePx / 2f, cy - sizePx / 2f)
    canvas.scale(scale, scale)
    iconPaint.strokeWidth = 2f
    iconPath.reset()
    when (kind) {
      DragShadowSpec.FileKind.FOLDER -> {
        iconPath.moveTo(4f, 20f)
        iconPath.lineTo(20f, 20f)
        iconPath.quadTo(22f, 20f, 22f, 18f)
        iconPath.lineTo(22f, 8f)
        iconPath.quadTo(22f, 6f, 20f, 6f)
        iconPath.lineTo(12.1f, 6f)
        iconPath.lineTo(10.1f, 3.6f)
        iconPath.quadTo(9.5f, 3f, 8.6f, 3f)
        iconPath.lineTo(4f, 3f)
        iconPath.quadTo(2f, 3f, 2f, 5f)
        iconPath.lineTo(2f, 18f)
        iconPath.quadTo(2f, 20f, 4f, 20f)
        iconPath.close()
      }
      DragShadowSpec.FileKind.IMAGE -> {
        iconPath.addRoundRect(RectF(3f, 3f, 21f, 21f), 2f, 2f, Path.Direction.CW)
        iconPath.addCircle(9f, 9f, 2f, Path.Direction.CW)
        iconPath.moveTo(21f, 15f)
        iconPath.lineTo(17.9f, 11.9f)
        iconPath.quadTo(16.5f, 10.5f, 15.1f, 11.9f)
        iconPath.lineTo(6f, 21f)
      }
      DragShadowSpec.FileKind.PDF, DragShadowSpec.FileKind.TEXT -> {
        addDocOutline(iconPath)
        iconPath.moveTo(8f, 13f); iconPath.lineTo(16f, 13f)
        iconPath.moveTo(8f, 17f); iconPath.lineTo(13f, 17f)
        if (kind == DragShadowSpec.FileKind.TEXT) {
          iconPath.moveTo(8f, 9f); iconPath.lineTo(10f, 9f)
        }
      }
      DragShadowSpec.FileKind.AUDIO -> {
        iconPath.moveTo(9f, 18f); iconPath.lineTo(9f, 5f); iconPath.lineTo(21f, 3f); iconPath.lineTo(21f, 16f)
        iconPath.addCircle(6f, 18f, 3f, Path.Direction.CW)
        iconPath.addCircle(18f, 16f, 3f, Path.Direction.CW)
      }
      DragShadowSpec.FileKind.VIDEO -> {
        iconPath.addRoundRect(RectF(2f, 5f, 15f, 19f), 2f, 2f, Path.Direction.CW)
        iconPath.moveTo(15f, 10f); iconPath.lineTo(22f, 6f); iconPath.lineTo(22f, 18f); iconPath.lineTo(15f, 14f)
      }
      DragShadowSpec.FileKind.ARCHIVE -> {
        iconPath.addRoundRect(RectF(3f, 4f, 21f, 8f), 1f, 1f, Path.Direction.CW)
        iconPath.moveTo(5f, 8f); iconPath.lineTo(5f, 18f); iconPath.quadTo(5f, 20f, 7f, 20f)
        iconPath.lineTo(17f, 20f); iconPath.quadTo(19f, 20f, 19f, 18f); iconPath.lineTo(19f, 8f)
        iconPath.moveTo(10f, 12f); iconPath.lineTo(14f, 12f)
      }
      DragShadowSpec.FileKind.FILE -> {
        addDocOutline(iconPath)
      }
    }
    canvas.drawPath(iconPath, iconPaint)
    canvas.restoreToCount(save)
  }

  private fun addDocOutline(p: Path) {
    p.moveTo(14.5f, 2f)
    p.lineTo(6f, 2f)
    p.quadTo(4f, 2f, 4f, 4f)
    p.lineTo(4f, 20f)
    p.quadTo(4f, 22f, 6f, 22f)
    p.lineTo(18f, 22f)
    p.quadTo(20f, 22f, 20f, 20f)
    p.lineTo(20f, 7.5f)
    p.close()
    p.moveTo(14f, 2f)
    p.lineTo(14f, 8f)
    p.lineTo(20f, 8f)
  }

  /**
   * Play the delayed pop-in animation matching sample-fixplor-drag.html by calling
   * View.updateDragShadow on each frame. Returns a cancel callback for drag end / teardown.
   */
  fun startEntranceAnimation(view: View): () -> Unit {
    val totalMs = cardStyle.animTotalDurationMs
    if (!animationsEnabled || totalMs <= 0L) {
      progress = 1f
      return {}
    }
    var cancelled = false
    val animator = ValueAnimator.ofFloat(0f, 1f).apply {
      duration = totalMs
      interpolator = LinearInterpolator()
      addUpdateListener { va ->
        if (cancelled) return@addUpdateListener
        progress = va.animatedValue as Float
        runCatching { view.updateDragShadow(this@FileCardDragShadowBuilder) }
      }
      addListener(object : AnimatorListenerAdapter() {
        override fun onAnimationEnd(animation: Animator) {
          if (cancelled) return
          progress = 1f
          runCatching { view.updateDragShadow(this@FileCardDragShadowBuilder) }
        }
      })
      start()
    }
    return {
      if (!cancelled) {
        cancelled = true
        progress = 1f
        animator.cancel()
      }
    }
  }

  companion object {
    fun isDarkTheme(view: View): Boolean {
      val mode = view.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
      return mode == Configuration.UI_MODE_NIGHT_YES
    }

    fun areAnimationsEnabled(view: View): Boolean = try {
      Settings.Global.getFloat(
        view.context.contentResolver,
        Settings.Global.ANIMATOR_DURATION_SCALE,
        1f,
      ) > 0f
    } catch (_: Exception) {
      true
    }
  }
}
