package dev.fixplor.storage

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DragShadowSpecTest {
  @Test
  fun classifiesFileKindsFromMimeAndExtension() {
    assertEquals(DragShadowSpec.FileKind.FOLDER, DragShadowSpec.classifyFileKind("docs", isDir = true))
    assertEquals(DragShadowSpec.FileKind.IMAGE, DragShadowSpec.classifyFileKind("photo.jpg", null))
    assertEquals(DragShadowSpec.FileKind.IMAGE, DragShadowSpec.classifyFileKind("blob", "image/webp"))
    assertEquals(DragShadowSpec.FileKind.PDF, DragShadowSpec.classifyFileKind("spec.PDF", null))
    assertEquals(DragShadowSpec.FileKind.PDF, DragShadowSpec.classifyFileKind("doc", "application/pdf"))
    assertEquals(DragShadowSpec.FileKind.TEXT, DragShadowSpec.classifyFileKind("notes.md", null))
    assertEquals(DragShadowSpec.FileKind.TEXT, DragShadowSpec.classifyFileKind("data", "application/json"))
    assertEquals(DragShadowSpec.FileKind.AUDIO, DragShadowSpec.classifyFileKind("track.flac", null))
    assertEquals(DragShadowSpec.FileKind.VIDEO, DragShadowSpec.classifyFileKind("clip.mp4", null))
    assertEquals(DragShadowSpec.FileKind.ARCHIVE, DragShadowSpec.classifyFileKind("bundle.7z", null))
    assertEquals(DragShadowSpec.FileKind.FILE, DragShadowSpec.classifyFileKind("unknown.bin", "application/octet-stream"))
  }

  @Test
  fun formatsSingleAndMultipleLabels() {
    assertEquals("report.pdf", DragShadowSpec.formatLabel("dir/report.pdf", 1))
    assertEquals("3件のファイル", DragShadowSpec.formatLabel("a.txt", 3))
  }

  @Test
  fun computesCardMetricsWithinRangeAndBelowTouchPoint() {
    val style = DragShadowSpec.defaultStyle(dark = false)

    // Standard phone (412dp): 220..280dp, touch point is above the card top edge.
    val shortCard = DragShadowSpec.computeMetrics(screenWidthDp = 412f, style = style, desiredCardWidthDp = 90f)
    assertEquals(220f, shortCard.cardWidthDp, 0.01f)
    assertTrue("card must sit below touch point", shortCard.cardTopDp > shortCard.touchYDp)
    assertTrue("touch point must be inside shadow bounds", shortCard.touchYDp >= 0f && shortCard.touchXDp >= 0f)
    assertEquals(shortCard.shadowWidthDp / 2f, shortCard.touchXDp, 0.01f)

    val longCard = DragShadowSpec.computeMetrics(screenWidthDp = 412f, style = style, desiredCardWidthDp = 400f)
    assertEquals(280f, longCard.cardWidthDp, 0.01f)

    // Narrow screen (320dp): capped at 70% = 224dp.
    val narrow = DragShadowSpec.computeMetrics(screenWidthDp = 320f, style = style, desiredCardWidthDp = 280f)
    assertEquals(224f, narrow.cardWidthDp, 0.01f)

    // Very narrow screen (280dp): capped at 70% = 196dp even below 220dp floor.
    val veryNarrow = DragShadowSpec.computeMetrics(screenWidthDp = 280f, style = style, desiredCardWidthDp = 220f)
    assertEquals(196f, veryNarrow.cardWidthDp, 0.01f)
  }

  @Test
  fun middleTruncatesPreservingExtension() {
    val mono = { s: String -> s.length.toFloat() }
    assertEquals("short.txt", DragShadowSpec.middleTruncatePreservingExt("short.txt", 20f, mono))
    val got = DragShadowSpec.middleTruncatePreservingExt("very_long_project_report_2026_final.pdf", 16f, mono)
    assertTrue("keeps extension: $got", got.endsWith(".pdf"))
    assertTrue("contains ellipsis: $got", got.contains('\u2026'))
    assertTrue("fits max width: $got", got.length <= 16)

    val noExt = DragShadowSpec.middleTruncatePreservingExt("abcdefghijklmnopqrstuvwxyz", 10f, mono)
    assertTrue(noExt.endsWith('\u2026'))
    assertTrue(noExt.length <= 10)
  }

  @Test
  fun parsesHexColorsAndResolvesThemeOverrides() {
    assertEquals(0xFF112233.toInt(), DragShadowSpec.parseHexColor("#123"))
    assertEquals(0xFF1A2B3C.toInt(), DragShadowSpec.parseHexColor("#1a2b3c"))
    assertEquals(0x801A2B3C.toInt(), DragShadowSpec.parseHexColor("#801a2b3c"))
    assertNull(DragShadowSpec.parseHexColor("oklch(0.5 0.1 100)"))
    assertNull(DragShadowSpec.parseHexColor("#12"))

    val merged = DragShadowSpec.resolveStyle(
      dark = true,
      bg = "#202020",
      accent = "invalid",
      radiusDp = 12f,
      animDurationMs = 180L,
    )
    assertEquals(0xFF202020.toInt(), merged.bg)
    assertEquals(DragShadowSpec.DEFAULT_DARK.accent, merged.accent)
    assertEquals(12f, merged.radiusDp, 0.01f)
    assertEquals(180L, merged.animDurationMs)
    assertEquals(DragShadowSpec.DEFAULT_DARK.border, merged.border)
  }

  @Test
  fun animatesFromSnapStartToFullRest() {
    val style = DragShadowSpec.defaultStyle(dark = false)
    val start = DragShadowSpec.animFrame(0f, style)
    val mid = DragShadowSpec.animFrame(0.5f, style)
    val end = DragShadowSpec.animFrame(1f, style)
    assertEquals(style.animStartScale, start.scale, 0.001f)
    assertEquals(style.animStartAlpha, start.alpha, 0.001f)
    assertEquals(style.animStartOffsetYDp, start.offsetYDp, 0.001f)
    assertTrue("ease-out is past linear halfway", mid.scale > (style.animStartScale + 1f) / 2f)
    assertEquals(1f, end.scale, 0.001f)
    assertEquals(1f, end.alpha, 0.001f)
    assertEquals(0f, end.offsetYDp, 0.001f)
  }
}
