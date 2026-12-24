package dev.fixplor.storage

import java.util.Locale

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
    val grabMs: Long = 260L,
    val animStartScale: Float = 0.92f,
    val animPopScale: Float = 1.05f,
  ) {
    val animTotalDurationMs: Long get() = (grabMs * 1.25f).toLong().coerceAtLeast(0L)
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
  fun formatLabel(firstName: String, count: Int): String =
    if (count > 1) "${count}件のファイル" else DndRules.sanitizeFileName(firstName)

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
    grabMs: Long? = null,
  ): Style {
    val base = defaultStyle(dark)
    return base.copy(
      bg = parseHexColor(bg) ?: base.bg,
      surface2 = parseHexColor(surface2) ?: base.surface2,
      border = parseHexColor(border) ?: base.border,
      text = parseHexColor(text) ?: base.text,
      textMuted = parseHexColor(textMuted) ?: base.textMuted,
      accent = parseHexColor(accent) ?: base.accent,
      accentSoft = parseHexColor(accentSoft) ?: base.accentSoft,
      shadow = parseHexColor(shadow) ?: base.shadow,
      widthDp = widthDp?.takeIf { it.isFinite() && it in 120f..480f } ?: base.widthDp,
      heightDp = heightDp?.takeIf { it.isFinite() && it in 32f..96f } ?: base.heightDp,
      offsetYDp = offsetYDp?.takeIf { it.isFinite() && it in -200f..200f } ?: base.offsetYDp,
      radiusDp = radiusDp?.takeIf { it.isFinite() && it in 0f..32f } ?: base.radiusDp,
      padXDp = padXDp?.takeIf { it.isFinite() && it in 4f..32f } ?: base.padXDp,
      gapDp = gapDp?.takeIf { it.isFinite() && it in 2f..24f } ?: base.gapDp,
      textSizeDp = textSizeDp?.takeIf { it.isFinite() && it in 10f..24f } ?: base.textSizeDp,
      grabMs = grabMs?.takeIf { it in 0L..1000L } ?: base.grabMs,
    )
  }

  /**
   * Compute card and shadow dimensions in dp.
   * Uses CSS --ghost-w (default 240dp) x --ghost-h (default 46dp), capped at maxScreenRatio
   * on very narrow split-screen windows. Touch point sits at the card center shifted by
   * --ghost-y (0 = centered directly under the finger).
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
    val touchX = shadowW / 2f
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
    return when {
      t < 0.45f -> AnimFrame(scale = style.animStartScale, alpha = 0f)
      t < 0.80f -> {
        val u = (t - 0.45f) / 0.35f
        AnimFrame(
          scale = style.animStartScale + (style.animPopScale - style.animStartScale) * u,
          alpha = u.coerceIn(0f, 1f),
        )
      }
      else -> {
        val u = (t - 0.80f) / 0.20f
        AnimFrame(
          scale = style.animPopScale + (1f - style.animPopScale) * u,
          alpha = 1f,
        )
      }
    }
  }
}
