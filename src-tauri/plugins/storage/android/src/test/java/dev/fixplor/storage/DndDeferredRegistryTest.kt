package dev.fixplor.storage

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.FileNotFoundException
import java.nio.file.Files
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class DndDeferredRegistryTest {
  @Test
  fun registersOpaqueTokensAndSanitizesMetadataWithoutSecrets() {
    val reg = DndDeferredRegistry()
    val t1 = reg.register("k1", "../../secret/report.pdf", "application/pdf", 1234L, nowMs = 100L)
    val t2 = reg.register("k2", "report.pdf", "", -5L, nowMs = 100L)
    assertTrue(reg.isValidToken(t1))
    assertTrue(reg.isValidToken(t2))
    assertNotEquals(t1, t2)
    assertFalse(reg.isValidToken("../evil"))
    assertFalse(reg.isValidToken("short"))

    val m1 = reg.queryMeta(t1, nowMs = 200L)!!
    assertEquals("report.pdf", m1.displayName)
    assertEquals("application/pdf", m1.mime)
    assertEquals(1234L, m1.size)

    val m2 = reg.queryMeta(t2, nowMs = 200L)!!
    assertEquals("application/octet-stream", m2.mime)
    assertEquals(-1L, m2.size)
  }

  @Test
  fun keepsEveryFileOfALargeDrag() {
    val reg = DndDeferredRegistry()
    val tokens = (0 until 1000).map { reg.register("k$it", "f$it.txt", "text/plain", 1L, nowMs = 100L) }
    assertEquals("f0.txt", reg.queryMeta(tokens.first(), nowMs = 200L)!!.displayName)
    assertEquals("f999.txt", reg.queryMeta(tokens.last(), nowMs = 200L)!!.displayName)
  }

  @Test
  fun downloadsOnlyOnOpenFileAndSupportsConcurrentWaiters() {
    val root = Files.createTempDirectory("fixplor-deferred-test").toFile()
    val threads = ArrayList<Thread>()
    try {
      val fileA = root.resolve("a.bin").apply { writeText("hello-a") }
      val fileB = root.resolve("b.bin").apply { writeText("hello-b") }
      val reg = DndDeferredRegistry(ttlMs = 60_000L, openTimeoutMs = 5_000L)
      val tokA = reg.register("ka", "a.bin", "application/octet-stream", 7L, nowMs = 0L)
      val tokB = reg.register("kb", "b.bin", "application/octet-stream", 7L, nowMs = 0L)

      val reqCountA = AtomicInteger(0)
      val reqCountB = AtomicInteger(0)

      // Either waiter of a token may be the one that sends the request, so all of them count it.
      fun open(token: String, key: String, requests: AtomicInteger): FutureTask<String> {
        val task = FutureTask {
          reg.openOrAwait(token, "r", root.canonicalPath, nowMs = 10L) { _, k ->
            assertEquals(key, k)
            requests.incrementAndGet()
          }.readText()
        }
        threads.add(Thread(task).apply { isDaemon = true; start() })
        return task
      }

      val fA1 = open(tokA, "ka", reqCountA)
      val fA2 = open(tokA, "ka", reqCountA)
      val fB = open(tokB, "kb", reqCountB)

      // Provide nothing until all three are blocked waiting; their timed latch wait is the only timed wait.
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (threads.any { it.state != Thread.State.TIMED_WAITING }) {
        assertTrue("all openers must block", threads.all { it.isAlive } && System.nanoTime() < deadline)
        Thread.sleep(1)
      }
      // Provide B before A to verify independent concurrent waiters never block each other.
      assertTrue(reg.provide(tokB, fileB, root.canonicalPath, null))
      assertEquals("hello-b", fB.get(5, TimeUnit.SECONDS))
      assertTrue(reg.provide(tokA, fileA, root.canonicalPath, null))
      assertEquals("hello-a", fA1.get(5, TimeUnit.SECONDS))
      assertEquals("hello-a", fA2.get(5, TimeUnit.SECONDS))
      assertEquals(1, reqCountA.get())
      assertEquals(1, reqCountB.get())
    } finally {
      threads.forEach { it.interrupt() }
      root.deleteRecursively()
    }
  }

  @Test
  fun rejectsWriteModeOutsideRootExpiredAndCancelledRequests() {
    val root = Files.createTempDirectory("fixplor-deferred-sec").toFile()
    val outside = Files.createTempFile("outside", ".txt").toFile().apply { writeText("secret") }
    try {
      val reg = DndDeferredRegistry(ttlMs = 100L, openTimeoutMs = 2_000L)
      val tok = reg.register("k1", "ok.txt", "text/plain", 4L, nowMs = 0L)

      val writeRejected = try {
        reg.openOrAwait(tok, "rw", root.canonicalPath, nowMs = 10L) { _, _ -> }
        false
      } catch (_: FileNotFoundException) {
        true
      }
      assertTrue(writeRejected)

      val outsideRejected = try {
        reg.openOrAwait(tok, "r", root.canonicalPath, nowMs = 10L) { t, _ ->
          reg.provide(t, outside, root.canonicalPath, null)
        }
        false
      } catch (_: FileNotFoundException) {
        true
      }
      assertTrue(outsideRejected)

      val tok2 = reg.register("k2", "exp.txt", "text/plain", 4L, nowMs = 0L)
      assertNull(reg.queryMeta(tok2, nowMs = 200L))
      val expired = try {
        reg.openOrAwait(tok2, "r", root.canonicalPath, nowMs = 200L) { _, _ -> }
        false
      } catch (_: FileNotFoundException) {
        true
      }
      assertTrue(expired)

      val tok3 = reg.register("k3", "cancel.txt", "text/plain", 4L, nowMs = 300L)
      val failedOnDestroy = try {
        reg.openOrAwait(tok3, "r", root.canonicalPath, nowMs = 310L) { _, _ ->
          reg.failAll("終了しました")
        }
        false
      } catch (_: FileNotFoundException) {
        true
      }
      assertTrue(failedOnDestroy)
    } finally {
      outside.delete()
      root.deleteRecursively()
    }
  }

  @Test
  fun notifiesTimeoutOnceAndRejectsLateProvide() {
    val root = Files.createTempDirectory("fixplor-deferred-timeout").toFile()
    try {
      val file = root.resolve("late.txt").apply { writeText("late") }
      val reg = DndDeferredRegistry(ttlMs = 60_000L, openTimeoutMs = 30L)
      val tok = reg.register("k-slow", "late.txt", "text/plain", 4L, nowMs = 0L)
      val timedOut = AtomicInteger(0)
      val failed = try {
        reg.openOrAwait(
          token = tok,
          mode = "r",
          rootCanonical = root.canonicalPath,
          nowMs = 10L,
          onTimeout = { t, k ->
            assertEquals(tok, t)
            assertEquals("k-slow", k)
            timedOut.incrementAndGet()
          },
        ) { _, _ -> }
        false
      } catch (_: FileNotFoundException) {
        true
      }
      assertTrue(failed)
      assertEquals(1, timedOut.get())
      assertFalse(reg.provide(tok, file, root.canonicalPath, null))
    } finally {
      root.deleteRecursively()
    }
  }
}
