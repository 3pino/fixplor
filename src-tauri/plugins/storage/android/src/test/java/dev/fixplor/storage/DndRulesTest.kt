package dev.fixplor.storage

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.nio.file.Files

class DndRulesTest {
  @Test
  fun ignoresLocalAndInternalDrags() {
    assertTrue(DndRules.shouldIgnoreDragStart(hasLocalState = true, mimeTypes = listOf("image/png")))
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf("application/x-explorer-kit-items")))
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf("APPLICATION/X-FIXPLOR-TAB")))
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf("application/x-fixplor-bookmark")))
    assertFalse(DndRules.shouldIgnoreDragStart(false, listOf("image/png", "application/pdf")))
    assertFalse(DndRules.shouldIgnoreDragStart(false, listOf("text/plain")))
    assertFalse(DndRules.shouldIgnoreDragStart(false, emptyList()))
  }

  @Test
  fun acceptsOnlyOtherAppContentUris() {
    val own = "dev.fixplor.app"
    assertTrue(DndRules.isSafeIncomingUri("content", "com.example.files.provider", null, own))
    assertTrue(DndRules.isSafeIncomingUri("CONTENT", "media", "", own))
    assertFalse(DndRules.isSafeIncomingUri("file", "", null, own))
    assertFalse(DndRules.isSafeIncomingUri("content", "dev.fixplor.app.fileprovider", null, own))
    assertFalse(DndRules.isSafeIncomingUri("content", "DEV.FIXPLOR.APP.fileprovider", null, own))
    assertFalse(DndRules.isSafeIncomingUri("content", "dev.fixplor.app", null, own))
    assertFalse(DndRules.isSafeIncomingUri("content", "com.example.provider", "user", own))
    assertFalse(DndRules.isSafeIncomingUri("content", "  ", null, own))
    assertFalse(DndRules.isSafeIncomingUri(null, "com.example.provider", null, own))
  }

  @Test
  fun sanitizesUntrustedFileNames() {
    assertEquals("secret.txt", DndRules.sanitizeFileName("../../etc/secret.txt"))
    assertEquals("c.png", DndRules.sanitizeFileName("a\\b\\c.png"))
    assertEquals("ab.txt", DndRules.sanitizeFileName("a\u0000b\n\r\t.txt"))
    assertEquals("file", DndRules.sanitizeFileName(".."))
    assertEquals("file", DndRules.sanitizeFileName("."))
    assertEquals("file.jpg", DndRules.sanitizeFileName("", "jpg"))
    assertEquals("file", DndRules.sanitizeFileName("", "../bad"))
    assertEquals("report..pdf", DndRules.sanitizeFileName("report..pdf"))
    assertEquals("a_b_c.txt", DndRules.sanitizeFileName("a:b*c.txt"))
    assertEquals("資料.pdf", DndRules.sanitizeFileName("  資料.pdf  "))

    val longName = "a".repeat(300) + ".jpg"
    val truncated = DndRules.sanitizeFileName(longName)
    assertTrue(truncated.endsWith(".jpg"))
    assertTrue(truncated.toByteArray(Charsets.UTF_8).size <= DndRules.MAX_NAME_BYTES)
  }

  @Test
  fun deduplicatesMimeTypesWithFallback() {
    assertArrayEquals(
      arrayOf("image/png", "application/pdf"),
      DndRules.mimeTypesFor(listOf("image/png", "  ", "application/pdf", "image/png")),
    )
    assertArrayEquals(arrayOf("*/*"), DndRules.mimeTypesFor(emptyList()))
  }

  @Test
  fun convertsPhysicalPixelsToCssPixels() {
    assertEquals(100f, DndRules.toCssPx(250f, 2.5f), 0.001f)
    assertEquals(250f, DndRules.toCssPx(250f, 0f), 0.001f)
    assertEquals(250f, DndRules.toCssPx(250f, Float.NaN), 0.001f)
  }

  @Test
  fun streamsWithoutChangingBytes() {
    val src = ByteArray(200_000) { (it % 251).toByte() }
    val out = ByteArrayOutputStream()
    val copied = DndRules.copyStream(ByteArrayInputStream(src), out, bufferSize = 4096)
    assertEquals(src.size.toLong(), copied)
    assertArrayEquals(src, out.toByteArray())
  }

  @Test
  fun cleansUpStaleStagingDirs() {
    val root = Files.createTempDirectory("fixplor-dnd-test").toFile()
    try {
      val oldDir = root.resolve("old").apply { mkdirs(); resolve("a.txt").writeText("x"); setLastModified(1000L) }
      val newDir = root.resolve("new").apply { mkdirs(); resolve("b.txt").writeText("y"); setLastModified(5000L) }
      DndRules.cleanupStaleDirs(root, maxAgeMs = 2000L, nowMs = 6000L)
      assertFalse(oldDir.exists())
      assertTrue(newDir.exists())
      DndRules.cleanupStaleDirs(root, maxAgeMs = 0L, nowMs = 6000L)
      assertFalse(newDir.exists())
    } finally {
      root.deleteRecursively()
    }
  }
}
