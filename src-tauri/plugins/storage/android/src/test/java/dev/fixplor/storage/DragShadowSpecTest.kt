package dev.fixplor.storage

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DragShadowSpecTest {
  @Test
  fun formatLabelUsesCountForMultipleItems() {
    assertEquals("report.pdf", DragShadowSpec.formatLabel("report.pdf", 1))
    assertEquals("3件のファイル", DragShadowSpec.formatLabel("report.pdf", 3))
    assertEquals("3件の項目", DragShadowSpec.formatLabel("docs", 3, hasFolder = true))
  }

  @Test
  fun classifyFileKindDetectsMimeAndExtensions() {
    assertEquals(DragShadowSpec.FileKind.IMAGE, DragShadowSpec.classifyFileKind("photo.bin", "image/jpeg"))
    assertEquals(DragShadowSpec.FileKind.PDF, DragShadowSpec.classifyFileKind("doc.pdf"))
    assertEquals(DragShadowSpec.FileKind.AUDIO, DragShadowSpec.classifyFileKind("track.mp3"))
    assertEquals(DragShadowSpec.FileKind.VIDEO, DragShadowSpec.classifyFileKind("clip.mp4"))
    assertEquals(DragShadowSpec.FileKind.ARCHIVE, DragShadowSpec.classifyFileKind("backup.zip"))
    assertEquals(DragShadowSpec.FileKind.TEXT, DragShadowSpec.classifyFileKind("notes.md"))
    assertEquals(DragShadowSpec.FileKind.FOLDER, DragShadowSpec.classifyFileKind("docs", isDir = true))
    assertEquals(DragShadowSpec.FileKind.FILE, DragShadowSpec.classifyFileKind("blob.unknown"))
  }

  @Test
  fun computeMetricsCentersCardAtFingerByDefault() {
    val style = DragShadowSpec.defaultStyle(dark = true)
    val metrics = DragShadowSpec.computeMetrics(screenWidthDp = 412f, style = style)
    assertEquals(240f, metrics.cardWidthDp, 0.01f)
    assertEquals(46f, metrics.cardHeightDp, 0.01f)
    assertEquals(metrics.shadowWidthDp / 2f, metrics.touchXDp, 0.01f)
    assertEquals(metrics.shadowHeightDp / 2f, metrics.touchYDp, 0.01f)
  }

  @Test
  fun computeMetricsPutsTheFingerNearTheLeftEdgeWhenAsked() {
    val style = DragShadowSpec.resolveStyle(dark = false, widthDp = 314f, grabXDp = 41f)
    val metrics = DragShadowSpec.computeMetrics(screenWidthDp = 393f, style = style)
    assertEquals(metrics.cardLeftDp + 41f, metrics.touchXDp, 0.01f)
    // Never beyond the card, whatever was sent.
    val beyond = DragShadowSpec.computeMetrics(393f, style.copy(grabXDp = 900f))
    assertEquals(beyond.cardLeftDp + beyond.cardWidthDp, beyond.touchXDp, 0.01f)
  }

  @Test
  fun computeMetricsRespectsOffsetAndNarrowScreenCap() {
    val style = DragShadowSpec.resolveStyle(dark = false, offsetYDp = 12f)
    val narrow = DragShadowSpec.computeMetrics(screenWidthDp = 240f, style = style)
    assertEquals(204f, narrow.cardWidthDp, 0.01f)
    assertEquals(narrow.shadowHeightDp / 2f - 12f, narrow.touchYDp, 0.01f)
  }

  @Test
  fun placeCardImageKeepsImagePixelsWhenTheViewMatches() {
    // 393.090909 CSS px wide view of 1081 px drawn at 2.75 image px per CSS px.
    val placed = DragShadowSpec.placeCardImage(1000, 250, 2.75f, 1081, 393.09f, 181.8f, 45.45f)!!
    assertEquals(1000, placed.widthPx)
    assertEquals(250, placed.heightPx)
    assertEquals(500, placed.touchXPx)
    assertEquals(125, placed.touchYPx)
  }

  @Test
  fun placeCardImageFollowsTheMeasuredRatioNotTheOneItWasDrawnWith() {
    // Drawn at 2 image px per CSS px, but the WebView actually uses 3: the card grows by 1.5.
    val placed = DragShadowSpec.placeCardImage(600, 120, 2f, 1080, 360f, 150f, 30f)!!
    assertEquals(900, placed.widthPx)
    assertEquals(180, placed.heightPx)
    assertEquals(450, placed.touchXPx)
    assertEquals(90, placed.touchYPx)
  }

  @Test
  fun placeCardImageFallsBackToImagePixelsAndRejectsUnusableInput() {
    val noViewport = DragShadowSpec.placeCardImage(600, 120, 2f, 1080, null, null, null)!!
    assertEquals(600, noViewport.widthPx)
    assertEquals(300, noViewport.touchXPx)
    assertEquals(60, noViewport.touchYPx)
    val absurd = DragShadowSpec.placeCardImage(600, 120, 2f, 1080, 10f, null, null)!!
    assertEquals(600, absurd.widthPx)
    assertNull(DragShadowSpec.placeCardImage(600, 120, null, 1080, 360f, null, null))
    assertNull(DragShadowSpec.placeCardImage(600, 120, 0f, 1080, 360f, null, null))
    assertNull(DragShadowSpec.placeCardImage(0, 120, 2f, 1080, 360f, null, null))
  }

  @Test
  fun middleTruncatePreservesExtension() {
    val result = DragShadowSpec.middleTruncatePreservingExt(
      text = "very_long_quarterly_financial_report_2026_final.pdf",
      maxWidth = 18f,
    ) { it.length.toFloat() }
    assertTrue(result.endsWith(".pdf"))
    assertTrue(result.contains("\u2026"))
    assertTrue(result.length <= 18)
  }

  @Test
  fun middleTruncateLeavesShortNamesUnchanged() {
    val result = DragShadowSpec.middleTruncatePreservingExt(
      text = "memo.txt",
      maxWidth = 20f,
    ) { it.length.toFloat() }
    assertEquals("memo.txt", result)
  }

  @Test
  fun parseHexColorSupportsShortSixAndEightDigits() {
    assertEquals(0xFF112233.toInt(), DragShadowSpec.parseHexColor("#123"))
    assertEquals(0xFFECECE1.toInt(), DragShadowSpec.parseHexColor("#ecece1"))
    assertEquals(0x24605700, DragShadowSpec.parseHexColor("#24605700"))
    assertNull(DragShadowSpec.parseHexColor("oklch(0.5 0.1 104)"))
  }

  @Test
  fun resolveStyleAppliesCssTokenOverrides() {
    val resolved = DragShadowSpec.resolveStyle(
      dark = false,
      bg = "#FFFFFF",
      surface2 = "#EEEEEE",
      accent = "#123456",
      widthDp = 260f,
      heightDp = 50f,
      offsetYDp = 8f,
      radiusDp = 16f,
      grabMs = 300L,
    )
    assertEquals(0xFFFFFFFF.toInt(), resolved.bg)
    assertEquals(0xFFEEEEEE.toInt(), resolved.surface2)
    assertEquals(0xFF123456.toInt(), resolved.accent)
    assertEquals(260f, resolved.widthDp, 0.01f)
    assertEquals(50f, resolved.heightDp, 0.01f)
    assertEquals(8f, resolved.offsetYDp, 0.01f)
    assertEquals(16f, resolved.radiusDp, 0.01f)
    assertEquals(300L, resolved.grabMs)
    assertEquals(375L, resolved.animTotalDurationMs)
  }

  @Test
  fun animFrameMatchesSampleGrabKeyframes() {
    val style = DragShadowSpec.defaultStyle(dark = true)
    val start = DragShadowSpec.animFrame(0f, style)
    val hold = DragShadowSpec.animFrame(0.4f, style)
    val peak = DragShadowSpec.animFrame(0.8f, style)
    val end = DragShadowSpec.animFrame(1f, style)
    assertEquals(0f, start.alpha, 0.001f)
    assertEquals(1f, start.scale, 0.001f)
    assertEquals(0f, hold.alpha, 0.001f)
    assertEquals(1f, peak.alpha, 0.001f)
    assertEquals(1.05f, peak.scale, 0.001f)
    assertEquals(1f, end.alpha, 0.001f)
    assertEquals(1f, end.scale, 0.001f)

    // Large accessibility font/icon metrics must not be clamped back to defaults.
    val large = DragShadowSpec.resolveStyle(
      dark = true,
      widthDp = 500f,
      heightDp = 72f,
      textSizeDp = 28f,
      iconTileSizeDp = 40f,
      iconSizeDp = 28f,
      animStartScale = 0.92f,
    )
    assertEquals(500f, large.widthDp, 0.01f)
    assertEquals(72f, large.heightDp, 0.01f)
    assertEquals(28f, large.textSizeDp, 0.01f)
    assertEquals(40f, large.iconTileSizeDp, 0.01f)
    assertEquals(28f, large.iconSizeDp, 0.01f)
    assertEquals(1f, large.animStartScale, 0.001f)
  }
}
