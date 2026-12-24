package dev.fixplor.storage

import java.util.Locale

/**
 * Pure JVM specification and helpers for the Android drag shadow card.
 * Keeps visual token defaults, file-kind classification, middle truncation,
 * sizing, and entrance-animation math free of Android framework classes
 * so every rule can be unit-tested on the JVM.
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

  /** Single source of truth for card colors, geometry, typography, and animation. */
  data class Style(
    val bg: Int,
    val border: Int,
    val text: Int,
    val textMuted: Int,
    val accent: Int,
    val accentSoft: Int,
    val shadow: Int,
    val minWidthDp: Float = 220f,
    val maxWidthDp: Float = 280f,
    val maxScreenRatio: Float = 0.70f,
    val radiusDp: Float = 14f,
    val iconTileRadiusDp: Float = 8f,
    val iconTileSizeDp: Float = 30f,
    val iconSizeDp: Float = 18f,
    val padXDp: Float = 12f,
    val padYDp: Float = 8f,
    val gapDp: Float = 10f,
    val textSizeDp: Float = 14f,
    val borderWidthDp: Float = 1f,
    val shadowPadDp: Float = 12f,
    val touchGapDp: Float = 4f,
    val animDurationMs: Long = 170L,
    val animStartScale: Float = 0.90f,
    val animStartAlpha: Float = 0.35f,
    val animStartOffsetYDp: Float = 14f,
  )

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
    val offsetYDp: Float,
  )

  /** Fallback colors matching @3pino/design-system tokens.css (--hue: 104). */
  val DEFAULT_LIGHT = Style(
    bg = 0xFFECECE1.toInt(),
    border = 0xFFCCCBC0.toInt(),
    text = 0xFF1C1B13.toInt(),
    textMuted = 0xFF5F5E55.toInt(),
    accent = 0xFF605700.toInt(),
    accentSoft = 0x24605700,
    shadow = 0x2E1C1B13,
  )

  val DEFAULT_DARK = Style(
    bg = 0xFF191911.toInt(),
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

  /** Merge optional overrides passed from JS CSS tokens onto the default theme palette. */
  fun resolveStyle(
    dark: Boolean,
    bg: String? = null,
    border: String? = null,
    text: String? = null,
    textMuted: String? = null,
    accent: String? = null,
    accentSoft: String? = null,
    shadow: String? = null,
    radiusDp: Float? = null,
    padXDp: Float? = null,
    padYDp: Float? = null,
    gapDp: Float? = null,
    textSizeDp: Float? = null,
    animDurationMs: Long? = null,
  ): Style {
    val base = defaultStyle(dark)
    return base.copy(
      bg = parseHexColor(bg) ?: base.bg,
      border = parseHexColor(border) ?: base.border,
      text = parseHexColor(text) ?: base.text,
      textMuted = parseHexColor(textMuted) ?: base.textMuted,
      accent = parseHexColor(accent) ?: base.accent,
      accentSoft = parseHexColor(accentSoft) ?: base.accentSoft,
      shadow = parseHexColor(shadow) ?: base.shadow,
      radiusDp = radiusDp?.takeIf { it.isFinite() && it in 4f..28f } ?: base.radiusDp,
      padXDp = padXDp?.takeIf { it.isFinite() && it in 6f..24f } ?: base.padXDp,
      padYDp = padYDp?.takeIf { it.isFinite() && it in 4f..20f } ?: base.padYDp,
      gapDp = gapDp?.takeIf { it.isFinite() && it in 4f..20f } ?: base.gapDp,
      textSizeDp = textSizeDp?.takeIf { it.isFinite() && it in 11f..20f } ?: base.textSizeDp,
      animDurationMs = animDurationMs?.takeIf { it in 100L..300L } ?: base.animDurationMs,
    )
  }

  /**
   * Compute card and shadow dimensions in dp.
   * Width is clamped to 220–280dp, never exceeding 70% of screen width.
   * Touch point sits centered horizontally and just above the card top edge
   * so the card hangs immediately beneath the finger and clears the drop hint above.
   */
  fun computeMetrics(screenWidthDp: Float, style: Style, desiredCardWidthDp: Float? = null): Metrics {
    val safeScreen = if (screenWidthDp.isFinite() && screenWidthDp > 0f) screenWidthDp else 412f
    val screenCap = (safeScreen * style.maxScreenRatio).coerceAtLeast(1f)
    val minW = style.minWidthDp.coerceAtMost(screenCap)
    val maxW = style.maxWidthDp.coerceAtMost(screenCap)
    val cardW = (desiredCardWidthDp ?: maxW).coerceIn(minW, maxW)
    val cardH = style.padYDp * 2f + style.iconTileSizeDp
    val padTop = style.shadowPadDp
    val padBottom = style.shadowPadDp + style.animStartOffsetYDp
    val shadowW = cardW + style.shadowPadDp * 2f
    val shadowH = padTop + cardH + padBottom
    val touchX = shadowW / 2f
    val touchY = (padTop - style.touchGapDp).coerceAtLeast(0f)
    return Metrics(
      cardWidthDp = cardW,
      cardHeightDp = cardH,
      shadowWidthDp = shadowW,
      shadowHeightDp = shadowH,
      touchXDp = touchX,
      touchYDp = touchY,
      cardLeftDp = style.shadowPadDp,
      cardTopDp = padTop,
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

  /** Cubic ease-out animation frame for the snap-to-finger entrance (150–200ms). */
  fun animFrame(rawProgress: Float, style: Style): AnimFrame {
    val t = rawProgress.coerceIn(0f, 1f)
    val inv = 1f - t
    val eased = 1f - inv * inv * inv
    return AnimFrame(
      scale = style.animStartScale + (1f - style.animStartScale) * eased,
      alpha = (style.animStartAlpha + (1f - style.animStartAlpha) * eased).coerceIn(0f, 1f),
      offsetYDp = style.animStartOffsetYDp * (1f - eased),
    )
  }
}
