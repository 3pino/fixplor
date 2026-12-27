package dev.fixplor.storage

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.file.Files

class DndRulesTest {
  @Test
  fun ignoresLocalInternalAndTextOnlyDrags() {
    assertTrue(DndRules.shouldIgnoreDragStart(hasLocalState = true, mimeTypes = listOf("image/png")))
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf("application/x-explorer-kit-items")))
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf("APPLICATION/X-FIXPLOR-TAB")))
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf("application/x-fixplor-bookmark")))
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf("text/plain")))
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf("text/html", "TEXT/PLAIN")))
    assertFalse(DndRules.shouldIgnoreDragStart(false, listOf("image/png", "application/pdf")))
    assertFalse(DndRules.shouldIgnoreDragStart(false, listOf("text/plain", "image/png")))
    assertFalse(DndRules.shouldIgnoreDragStart(false, emptyList()))
  }

  @Test
  fun dragEventGateReturnsFalseUntilEndedForIgnoredDrag() {
    val gate = DndRules.DragEventGate()
    assertFalse(gate.onStarted(ignored = true))
    assertFalse(gate.shouldProcess(isEnded = false)) // ENTERED
    assertFalse(gate.shouldProcess(isEnded = false)) // LOCATION
    assertFalse(gate.shouldProcess(isEnded = false)) // DROP
    assertFalse(gate.shouldProcess(isEnded = false)) // EXITED
    assertFalse(gate.shouldProcess(isEnded = true))  // ENDED

    assertTrue(gate.onStarted(ignored = false))
    assertTrue(gate.shouldProcess(isEnded = false)) // ENTERED
    assertTrue(gate.shouldProcess(isEnded = false)) // LOCATION
    assertTrue(gate.shouldProcess(isEnded = false)) // DROP
    assertTrue(gate.shouldProcess(isEnded = true))  // ENDED
    assertFalse(gate.shouldProcess(isEnded = false))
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
  fun deduplicatesFileNamesCaseInsensitivelyWithinByteLimit() {
    val used = HashSet<String>()
    assertEquals("a.txt", DndRules.uniqueFileName("a.txt", used))
    assertEquals("a (2).txt", DndRules.uniqueFileName("a.txt", used))
    assertEquals("A (3).txt", DndRules.uniqueFileName("A.txt", used))
    assertEquals("readme", DndRules.uniqueFileName("readme", used))
    assertEquals("readme (2)", DndRules.uniqueFileName("readme", used))

    val longBase = "あ".repeat(84) + ".txt" // 252 + 4 -> sanitize truncates to <= 255
    val first = DndRules.uniqueFileName(DndRules.sanitizeFileName(longBase), used)
    val second = DndRules.uniqueFileName(DndRules.sanitizeFileName(longBase), used)
    assertTrue(first != second)
    assertTrue(second.endsWith(".txt"))
    assertTrue(second.toByteArray(Charsets.UTF_8).size <= DndRules.MAX_NAME_BYTES)
  }

  @Test
  fun deduplicatesMimeTypesWithFallback() {
    assertArrayEquals(
      arrayOf("image/png", "application/pdf"),
      DndRules.mimeTypesFor(listOf("image/png", "  ", "application/pdf", "image/png")),
    )
    assertArrayEquals(arrayOf("*/*"), DndRules.mimeTypesFor(emptyList()))
    val txtOutgoing = DndRules.outgoingMimeTypesFor(listOf("text/plain"))
    assertArrayEquals(arrayOf("text/plain", "text/uri-list"), txtOutgoing)
    assertFalse(DndRules.shouldIgnoreDragStart(false, txtOutgoing.toList()))
    assertArrayEquals(arrayOf("text/html", "text/uri-list"), DndRules.outgoingMimeTypesFor(listOf("text/html")))
    assertArrayEquals(arrayOf("TEXT/URI-LIST"), DndRules.outgoingMimeTypesFor(listOf("TEXT/URI-LIST")))
    assertArrayEquals(arrayOf("*/*", "text/uri-list"), DndRules.outgoingMimeTypesFor(emptyList()))
  }

  @Test
  fun evictsOnlyUnclaimedExpiredFinishedSessions() {
    assertTrue(
      DndRules.shouldEvictSession(
        done = true,
        hasWaiter = false,
        resolved = false,
        createdAtMs = 0L,
        nowMs = 60_000L,
        ttlMs = 60_000L,
      ),
    )
    // R1: Do not evict a session already handed out to JS while copying or awaiting overwrite confirmation.
    assertFalse(
      DndRules.shouldEvictSession(
        done = true,
        hasWaiter = false,
        resolved = true,
        createdAtMs = 0L,
        nowMs = 120_000L,
        ttlMs = 60_000L,
      ),
    )
    assertFalse(DndRules.shouldEvictSession(done = false, hasWaiter = false, resolved = false, createdAtMs = 0L, nowMs = 120_000L, ttlMs = 60_000L))
    assertFalse(DndRules.shouldEvictSession(done = true, hasWaiter = true, resolved = false, createdAtMs = 0L, nowMs = 120_000L, ttlMs = 60_000L))
    assertFalse(DndRules.shouldEvictSession(done = true, hasWaiter = false, resolved = false, createdAtMs = 10_000L, nowMs = 60_000L, ttlMs = 60_000L))
  }

  @Test
  fun convertsPhysicalPixelsToCssPixels() {
    assertEquals(100f, DndRules.toCssPx(250f, 2.5f), 0.001f)
    assertEquals(250f, DndRules.toCssPx(250f, 0f), 0.001f)
    assertEquals(250f, DndRules.toCssPx(250f, Float.NaN), 0.001f)
  }

  @Test
  fun streamsBoundedAndSupportsCancellation() {
    val src = ByteArray(200_000) { (it % 251).toByte() }
    val out = ByteArrayOutputStream()
    val copied = DndRules.copyStreamBounded(ByteArrayInputStream(src), out, maxBytes = 200_000L, bufferSize = 4096)
    assertEquals(src.size.toLong(), copied)
    assertArrayEquals(src, out.toByteArray())

    val limited = try {
      DndRules.copyStreamBounded(ByteArrayInputStream(src), ByteArrayOutputStream(), maxBytes = 10_000L, bufferSize = 4096)
      false
    } catch (_: DndRules.DropLimitException) {
      true
    }
    assertTrue(limited)

    var reads = 0
    val cancelled = try {
      DndRules.copyStreamBounded(
        ByteArrayInputStream(src),
        ByteArrayOutputStream(),
        isCancelled = { ++reads >= 3 },
        bufferSize = 4096,
      )
      false
    } catch (_: DndRules.DropCancelledException) {
      true
    }
    assertTrue(cancelled)

    assertTrue(DndRules.isNoSpaceError(IOException("write failed: ENOSPC (No space left on device)")))
    assertFalse(DndRules.isNoSpaceError(IOException("permission denied")))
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

  @Test
  fun classifiesOwnDragSeparatelyAndClaimsDropOnce() {
    assertEquals(
      DndRules.DragDecision.OWN_DRAG,
      DndRules.classifyDragStart(isOwnDrag = true, hasLocalState = true, mimeTypes = listOf("image/png", "text/uri-list")),
    )
    assertEquals(
      DndRules.DragDecision.IGNORE_TO_WEBVIEW,
      DndRules.classifyDragStart(isOwnDrag = false, hasLocalState = true, mimeTypes = listOf("image/png")),
    )
    assertEquals(
      DndRules.DragDecision.IGNORE_TO_WEBVIEW,
      DndRules.classifyDragStart(isOwnDrag = false, hasLocalState = false, mimeTypes = listOf("text/plain")),
    )
    assertEquals(
      DndRules.DragDecision.EXTERNAL_ACCEPT,
      DndRules.classifyDragStart(isOwnDrag = false, hasLocalState = false, mimeTypes = listOf("image/png", "text/uri-list")),
    )

    val gate = DndRules.DragEventGate()
    assertTrue(gate.onStarted(DndRules.DragDecision.OWN_DRAG))
    assertEquals(DndRules.DragDecision.OWN_DRAG, gate.consume(isEnded = false))
    assertEquals(DndRules.DragDecision.OWN_DRAG, gate.consume(isEnded = true))
    assertEquals(DndRules.DragDecision.IGNORE_TO_WEBVIEW, gate.consume(isEnded = false))

    val token = DndRules.OwnDragToken("own-1")
    assertTrue(token.tryClaim())
    assertFalse(token.tryClaim())

    // Tracks movement from first CSS position, including drag-away-and-back gestures.
    val still = DndRules.OwnDragToken("own-still")
    still.recordPosition(100f, 200f)
    still.recordPosition(104f, 203f)
    still.recordPosition(100f, 200f)
    assertFalse(still.moved)

    val movedBack = DndRules.OwnDragToken("own-moved")
    movedBack.recordPosition(100f, 200f)
    movedBack.recordPosition(Float.NaN, 200f)
    movedBack.recordPosition(115f, 200f)
    movedBack.recordPosition(100f, 200f)
    assertTrue(movedBack.moved)
    assertFalse(movedBack.rotated)

    // Rotation resets origin and moved so the jump never counts as moved,
    // while moving past the threshold after rotation DOES count as moved.
    val rotatedJump = DndRules.OwnDragToken("own-rot", initialRotation = 0)
    rotatedJump.recordPosition(100f, 200f)
    rotatedJump.recordRotation(1)
    rotatedJump.recordPosition(350f, 120f)
    assertTrue(rotatedJump.rotated)
    assertFalse(rotatedJump.moved)
    rotatedJump.recordPosition(355f, 122f)
    assertFalse(rotatedJump.moved)
    rotatedJump.recordPosition(380f, 120f)
    assertTrue(rotatedJump.moved)

    val movedThenRotated = DndRules.OwnDragToken("own-move-rot", initialRotation = 0)
    movedThenRotated.recordPosition(100f, 200f)
    movedThenRotated.recordPosition(160f, 200f)
    assertTrue(movedThenRotated.moved)
    movedThenRotated.recordRotation(2)
    assertTrue(movedThenRotated.rotated)
    assertFalse(movedThenRotated.moved)
    movedThenRotated.recordPosition(160f, 200f)
    assertFalse(movedThenRotated.moved)
    movedThenRotated.recordPosition(190f, 200f)
    assertTrue(movedThenRotated.moved)

    val sameRot = DndRules.OwnDragToken("own-same-rot")
    sameRot.recordRotation(0)
    sameRot.recordRotation(0)
    sameRot.recordPosition(100f, 200f)
    sameRot.recordPosition(120f, 200f)
    assertFalse(sameRot.rotated)
    assertTrue(sameRot.moved)

    // Released outside: the drag left the view and nothing was dropped in it.
    val left = DndRules.OwnDragToken("own-left")
    left.recordPosition(10f, 10f)
    assertFalse(left.droppedOutside)
    left.recordExit()
    assertTrue(left.droppedOutside)
    left.recordPosition(20f, 10f)
    assertFalse(left.droppedOutside)
    left.recordExit()
    left.tryClaim()
    assertFalse(left.droppedOutside)
    // A drag of folders only is of a type this app's own external drop handling ignores.
    assertTrue(DndRules.shouldIgnoreDragStart(false, listOf(DndRules.MIME_FOLDER_ONLY)))
  }
}
