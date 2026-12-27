package dev.fixplor.storage

import java.util.Locale
import kotlin.math.roundToInt

/**
 * Pure JVM specification and helpers for the Android drag shadow card.
 * All visual design values come from drag.css via JS (dragShadowStyle.ts);
 * defaults below are only fallbacks when CSS values are unavailable.
 */
object DragShadowSpec {
  enum class FileKind {
    FILE,
    IMAGE,
    PDF,
    TEXT,
    AUDIO,
    VIDEO,
    ARCHIVE,
    FOLDER,
  }

  /** Card colors, geometry, typography, and animation timing (mirroring drag.css). */
  data class Style(
    val bg: Int,
    val surface2: Int,
    val border: Int,
    val text: Int,
    val textMuted: Int,
    val accent: Int,
    val accentSoft: Int,
    val shadow: Int,
    val widthDp: Float = 240f,
    val heightDp: Float = 46f,
    val offsetYDp: Float = 0f,
    val maxScreenRatio: Float = 0.85f,
    val radiusDp: Float = 14f,
    val iconTileRadiusDp: Float = 8f,
    val iconTileSizeDp: Float = 30f,
    val iconSizeDp: Float = 18f,
    val padXDp: Float = 12f,
    val gapDp: Float = 10f,
    val textSizeDp: Float = 14f,
    val borderWidthDp: Float = 1f,
    val stackOffsetDp: Float = 4f,
    val shadowPadDp: Float = 16f,
    val shadowSpreadDp: Float = 5f,
    val shadowOffsetYDp: Float = 4f,
    val grabMs: Long = 260L,
    val animStartScale: Float = 1.0f,
    val animPopScale: Float = 1.05f,
    val animTotalRatio: Float = 1.25f,
    val animStartStop: Float = 0.45f,
    val animPopStop: Float = 0.80f,
    /** Finger to the card's left edge in dp. Null keeps the finger at the center of the card. */
    val grabXDp: Float? = null,
  ) {
    val animTotalDurationMs: Long get() = (grabMs * animTotalRatio.coerceAtLeast(0.1f)).toLong().coerceAtLeast(0L)
  }

  data class Metrics(
    val cardWidthDp: Float,
    val cardHeightDp: Float,
    val shadowWidthDp: Float,
    val shadowHeightDp: Float,
    val touchXDp: Float,
    val touchYDp: Float,
    val cardLeftDp: Float,
    val cardTopDp: Float,
  )

  data class AnimFrame(
    val scale: Float,
    val alpha: Float,
  )

  /** Where a card image rendered by the WebView goes, in physical pixels. */
  data class ImagePlacement(
    val widthPx: Int,
    val heightPx: Int,
    val touchXPx: Int,
    val touchYPx: Int,
  )

  /** Fallback colors matching @3pino/design-system tokens.css (--hue: 104). */
  val DEFAULT_LIGHT = Style(
    bg = 0xFFECECE1.toInt(),
    surface2 = 0xFFDFDFD3.toInt(),
    border = 0xFFCCCBC0.toInt(),
    text = 0xFF1C1B13.toInt(),
    textMuted = 0xFF5F5E55.toInt(),
    accent = 0xFF605700.toInt(),
    accentSoft = 0x24605700,
    shadow = 0x2E1C1B13,
  )

  val DEFAULT_DARK = Style(
    bg = 0xFF191911.toInt(),
    surface2 = 0xFF25241C.toInt(),
    border = 0xFF34332B.toInt(),
    text = 0xFFE9E9DD.toInt(),
    textMuted = 0xFFA09F95.toInt(),
    accent = 0xFFB9AE40.toInt(),
    accentSoft = 0x24B9AE40,
    shadow = 0x8C010000.toInt(),
  )

  private val IMAGE_EXT = Regex("\\.(png|jpe?g|gif|webp|bmp|avif|svg|ico)$", RegexOption.IGNORE_CASE)
  private val PDF_EXT = Regex("\\.pdf$", RegexOption.IGNORE_CASE)
  private val AUDIO_EXT = Regex("\\.(mp3|m4a|flac|wav|ogg|opus|aac)$", RegexOption.IGNORE_CASE)
  private val VIDEO_EXT = Regex("\\.(mp4|m4v|webm|mov|ogv|mkv|avi)$", RegexOption.IGNORE_CASE)
  private val ARCHIVE_EXT = Regex("\\.(zip|7z|tar|gz|bz2|xz|rar)$", RegexOption.IGNORE_CASE)
  private val TEXT_EXT = Regex("\\.(txt|md|markdown|json|ya?ml|toml|xml|csv|tsv|log|rs|kt|java|ts|tsx|js|jsx|mjs|cjs|svelte|css|scss|html?|sh|py|go|c|h|cpp|hpp)$", RegexOption.IGNORE_CASE)

  private val HEX_COLOR = Regex("^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
  private const val MAX_KEEP_EXT_LEN = 12
  private const val ELLIPSIS = "\u2026"

  fun defaultStyle(dark: Boolean): Style = if (dark) DEFAULT_DARK else DEFAULT_LIGHT

  fun classifyFileKind(name: String, mime: String? = null, isDir: Boolean = false): FileKind {
    if (isDir) return FileKind.FOLDER
    val m = mime?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() && it != "application/octet-stream" }
    if (m != null) {
      when {
        m.startsWith("image/") -> return FileKind.IMAGE
        m == "application/pdf" -> return FileKind.PDF
        m.startsWith("audio/") -> return FileKind.AUDIO
        m.startsWith("video/") -> return FileKind.VIDEO
        m.startsWith("text/") || m == "application/json" || m == "application/xml" || m == "application/javascript" -> return FileKind.TEXT
        m == "application/zip" || m == "application/x-7z-compressed" || m == "application/gzip" || m == "application/x-tar" -> return FileKind.ARCHIVE
      }
    }
    return when {
      IMAGE_EXT.containsMatchIn(name) -> FileKind.IMAGE
      PDF_EXT.containsMatchIn(name) -> FileKind.PDF
      AUDIO_EXT.containsMatchIn(name) -> FileKind.AUDIO
      VIDEO_EXT.containsMatchIn(name) -> FileKind.VIDEO
      ARCHIVE_EXT.containsMatchIn(name) -> FileKind.ARCHIVE
      TEXT_EXT.containsMatchIn(name) -> FileKind.TEXT
      else -> FileKind.FILE
    }
  }

  /** Format label for the card: single filename or "N件のファイル". */
  fun formatLabel(firstName: String, count: Int, hasFolder: Boolean = false): String =
    if (count > 1) "${count}件の${if (hasFolder) "項目" else "ファイル"}" else DndRules.sanitizeFileName(firstName)

  /** Parse #RGB, #RRGGBB, or #AARRGGBB into an ARGB Int. */
  fun parseHexColor(raw: String?): Int? {
    val s = raw?.trim() ?: return null
    if (!HEX_COLOR.matches(s)) return null
    val hex = s.substring(1)
    return when (hex.length) {
      3 -> {
        val r = hex[0].digitToInt(16) * 17
        val g = hex[1].digitToInt(16) * 17
        val b = hex[2].digitToInt(16) * 17
        (0xFF shl 24) or (r shl 16) or (g shl 8) or b
      }
      6 -> (0xFF000000L or hex.toLong(16)).toInt()
      8 -> hex.toLong(16).toInt()
      else -> null
    }
  }

  /** Merge CSS token values passed from JS (drag.css) onto the fallback palette. */
  fun resolveStyle(
    dark: Boolean,
    bg: String? = null,
    surface2: String? = null,
    border: String? = null,
    text: String? = null,
    textMuted: String? = null,
    accent: String? = null,
    accentSoft: String? = null,
    shadow: String? = null,
    widthDp: Float? = null,
    heightDp: Float? = null,
    offsetYDp: Float? = null,
    radiusDp: Float? = null,
    padXDp: Float? = null,
    gapDp: Float? = null,
    textSizeDp: Float? = null,
    borderWidthDp: Float? = null,
    stackOffsetDp: Float? = null,
    iconTileSizeDp: Float? = null,
    iconTileRadiusDp: Float? = null,
    iconSizeDp: Float? = null,
    shadowPadDp: Float? = null,
    shadowSpreadDp: Float? = null,
    shadowOffsetYDp: Float? = null,
    grabMs: Long? = null,
    animStartScale: Float? = null,
    animPopScale: Float? = null,
    animTotalRatio: Float? = null,
    animStartStop: Float? = null,
    animPopStop: Float? = null,
    grabXDp: Float? = null,
  ): Style {
    val base = defaultStyle(dark)
    val startStop = animStartStop?.takeIf { it.isFinite() && it in 0.05f..0.90f } ?: base.animStartStop
    val popStop = animPopStop?.takeIf { it.isFinite() && it in (startStop + 0.05f)..0.98f } ?: base.animPopStop.coerceAtLeast(startStop + 0.05f).coerceAtMost(0.98f)
    return base.copy(
      bg = parseHexColor(bg) ?: base.bg,
      surface2 = parseHexColor(surface2) ?: base.surface2,
      border = parseHexColor(border) ?: base.border,
      text = parseHexColor(text) ?: base.text,
      textMuted = parseHexColor(textMuted) ?: base.textMuted,
      accent = parseHexColor(accent) ?: base.accent,
      accentSoft = parseHexColor(accentSoft) ?: base.accentSoft,
      shadow = parseHexColor(shadow) ?: base.shadow,
      widthDp = widthDp?.takeIf { it.isFinite() && it in 120f..640f } ?: base.widthDp,
      heightDp = heightDp?.takeIf { it.isFinite() && it in 32f..128f } ?: base.heightDp,
      offsetYDp = offsetYDp?.takeIf { it.isFinite() && it in -200f..200f } ?: base.offsetYDp,
      radiusDp = radiusDp?.takeIf { it.isFinite() && it in 0f..32f } ?: base.radiusDp,
      padXDp = padXDp?.takeIf { it.isFinite() && it in 4f..48f } ?: base.padXDp,
      gapDp = gapDp?.takeIf { it.isFinite() && it in 2f..32f } ?: base.gapDp,
      textSizeDp = textSizeDp?.takeIf { it.isFinite() && it in 8f..48f } ?: base.textSizeDp,
      borderWidthDp = borderWidthDp?.takeIf { it.isFinite() && it in 0f..6f } ?: base.borderWidthDp,
      stackOffsetDp = stackOffsetDp?.takeIf { it.isFinite() && it in 0f..16f } ?: base.stackOffsetDp,
      // The icon view shows 64dp icons: the card drawn here must not fall back to the small default for them.
      iconTileSizeDp = iconTileSizeDp?.takeIf { it.isFinite() && it in 16f..120f } ?: base.iconTileSizeDp,
      iconTileRadiusDp = iconTileRadiusDp?.takeIf { it.isFinite() && it in 0f..24f } ?: base.iconTileRadiusDp,
      iconSizeDp = iconSizeDp?.takeIf { it.isFinite() && it in 8f..96f } ?: base.iconSizeDp,
      shadowPadDp = shadowPadDp?.takeIf { it.isFinite() && it in 0f..48f } ?: base.shadowPadDp,
      shadowSpreadDp = shadowSpreadDp?.takeIf { it.isFinite() && it in 0f..24f } ?: base.shadowSpreadDp,
      shadowOffsetYDp = shadowOffsetYDp?.takeIf { it.isFinite() && it in 0f..24f } ?: base.shadowOffsetYDp,
      grabMs = grabMs?.takeIf { it in 0L..1000L } ?: base.grabMs,
      animStartScale = animStartScale?.takeIf { it.isFinite() && it in 1.0f..1.5f } ?: base.animStartScale,
      animPopScale = animPopScale?.takeIf { it.isFinite() && it in 1.0f..1.5f } ?: base.animPopScale,
      animTotalRatio = animTotalRatio?.takeIf { it.isFinite() && it in 0.1f..3f } ?: base.animTotalRatio,
      animStartStop = startStop,
      animPopStop = popStop,
      grabXDp = grabXDp?.takeIf { it.isFinite() && it in 0f..640f },
    )
  }

  /**
   * Size the card image so that 1 CSS px of it covers as many physical pixels as 1 CSS px of the WebView.
   * The ratio is measured (WebView width in pixels / visible viewport width in CSS px), so the card
   * matches the list row without assuming anything about density or font settings.
   * [imageScale] is the number of image pixels per CSS px. Returns null for unusable input.
   */
  fun placeCardImage(
    imageWidth: Int,
    imageHeight: Int,
    imageScale: Float?,
    viewWidthPx: Int,
    viewportWidthCss: Float?,
    hotXCss: Float?,
    hotYCss: Float?,
  ): ImagePlacement? {
    if (imageWidth <= 0 || imageHeight <= 0) return null
    val scale = imageScale?.takeIf { it.isFinite() && it > 0f } ?: return null
    val viewport = viewportWidthCss?.takeIf { it.isFinite() && it > 0f }
    val measured = if (viewport != null && viewWidthPx > 0) viewWidthPx / viewport else scale
    // A ratio far from the one the image was drawn with means the inputs do not describe the same view.
    var factor = measured / scale
    if (factor < 0.25f || factor > 4f) factor = 1f
    // Rounding of the viewport width must not resample the image.
    if (factor > 0.99f && factor < 1.01f) factor = 1f
    val width = (imageWidth * factor).roundToInt().coerceAtLeast(1)
    val height = (imageHeight * factor).roundToInt().coerceAtLeast(1)
    val touchX = hotXCss?.takeIf { it.isFinite() }?.let { (it * scale * factor).roundToInt() } ?: (width / 2)
    val touchY = hotYCss?.takeIf { it.isFinite() }?.let { (it * scale * factor).roundToInt() } ?: (height / 2)
    return ImagePlacement(width, height, touchX.coerceIn(0, width), touchY.coerceIn(0, height))
  }

  /**
   * Compute card and shadow dimensions in dp.
   * Uses CSS --ghost-w (default 240dp) x --ghost-h (default 46dp), capped at maxScreenRatio
   * on very narrow split-screen windows. The touch point is [Style.grabXDp] from the card's left edge
   * (the center when null), and at the card center shifted by --ghost-y vertically.
   */
  fun computeMetrics(screenWidthDp: Float, style: Style): Metrics {
    val safeScreen = if (screenWidthDp.isFinite() && screenWidthDp > 0f) screenWidthDp else 412f
    val screenCap = (safeScreen * style.maxScreenRatio).coerceAtLeast(1f)
    val cardW = style.widthDp.coerceAtMost(screenCap)
    val cardH = style.heightDp.coerceAtLeast(1f)
    val scaleExtraX = cardW * (style.animPopScale - 1f).coerceAtLeast(0f) / 2f
    val scaleExtraY = cardH * (style.animPopScale - 1f).coerceAtLeast(0f) / 2f
    val padX = style.shadowPadDp + style.stackOffsetDp + scaleExtraX
    val padY = style.shadowPadDp + style.stackOffsetDp + scaleExtraY
    val shadowW = cardW + padX * 2f
    val shadowH = cardH + padY * 2f
    val touchX = style.grabXDp?.let { padX + it.coerceIn(0f, cardW) } ?: (shadowW / 2f)
    val touchY = (shadowH / 2f - style.offsetYDp).coerceIn(0f, shadowH)
    return Metrics(
      cardWidthDp = cardW,
      cardHeightDp = cardH,
      shadowWidthDp = shadowW,
      shadowHeightDp = shadowH,
      touchXDp = touchX,
      touchYDp = touchY,
      cardLeftDp = padX,
      cardTopDp = padY,
    )
  }

  /**
   * Shorten a filename so it fits within [maxWidth], replacing part of the stem
   * with an ellipsis while keeping the file extension visible whenever possible.
   */
  fun middleTruncatePreservingExt(text: String, maxWidth: Float, measure: (String) -> Float): String {
    if (text.isEmpty() || maxWidth <= 0f) return ""
    if (measure(text) <= maxWidth) return text

    val dot = text.lastIndexOf('.')
    val hasExt = dot > 0 && dot < text.length - 1 && (text.length - dot) <= MAX_KEEP_EXT_LEN
    if (hasExt) {
      val stem = text.substring(0, dot)
      val ext = text.substring(dot)
      val tail = ELLIPSIS + ext
      if (measure(tail) <= maxWidth) {
        var lo = 0
        var hi = stem.length
        while (lo < hi) {
          val mid = (lo + hi + 1) ushr 1
          val safeEnd = adjustSurrogateBoundary(stem, mid)
          val candidate = stem.substring(0, safeEnd) + tail
          if (measure(candidate) <= maxWidth) {
            lo = mid
          } else {
            hi = mid - 1
          }
        }
        val finalEnd = adjustSurrogateBoundary(stem, lo)
        return stem.substring(0, finalEnd) + tail
      }
    }

    if (measure(ELLIPSIS) > maxWidth) return ELLIPSIS
    var lo = 0
    var hi = text.length
    while (lo < hi) {
      val mid = (lo + hi + 1) ushr 1
      val safeEnd = adjustSurrogateBoundary(text, mid)
      if (measure(text.substring(0, safeEnd) + ELLIPSIS) <= maxWidth) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }
    return text.substring(0, adjustSurrogateBoundary(text, lo)) + ELLIPSIS
  }

  private fun adjustSurrogateBoundary(s: String, index: Int): Int {
    if (index <= 0 || index >= s.length) return index.coerceIn(0, s.length)
    return if (Character.isLowSurrogate(s[index]) && Character.isHighSurrogate(s[index - 1])) index - 1 else index
  }

  /**
   * Keyframe curve matching sample-fixplor-drag.html card grab animation:
   * - 0.00..0.45: invisible (alpha 0, scale 0.92) while WebView flyers converge onto the finger
   * - 0.45..0.80: fade in 0 -> 1 and pop scale 0.92 -> 1.05
   * - 0.80..1.00: settle scale 1.05 -> 1.00 at alpha 1
   */
  fun animFrame(rawProgress: Float, style: Style): AnimFrame {
    val t = rawProgress.coerceIn(0f, 1f)
    val startScale = style.animStartScale.coerceAtLeast(1f)
    val popScale = style.animPopScale.coerceAtLeast(startScale)
    val startStop = style.animStartStop.coerceIn(0.05f, 0.90f)
    val popStop = style.animPopStop.coerceIn(startStop + 0.05f, 0.98f)
    return when {
      t < startStop -> AnimFrame(scale = startScale, alpha = 0f)
      t < popStop -> {
        val u = (t - startStop) / (popStop - startStop)
        AnimFrame(
          scale = startScale + (popScale - startScale) * u,
          alpha = u.coerceIn(0f, 1f),
        )
      }
      else -> {
        val u = (t - popStop) / (1f - popStop)
        AnimFrame(
          scale = popScale + (1f - popScale) * u,
          alpha = 1f,
        )
      }
    }
  }
}
