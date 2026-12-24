package dev.fixplor.storage

import java.io.File
import java.io.FileNotFoundException
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * In-memory registry backing deferred outgoing drag-and-drop URIs.
 * Receiving apps get an unguessable opaque URI immediately when drag starts; the actual
 * download only runs when the receiver calls openFile(uri, "r") on a binder thread.
 * Dropping inside the same app never calls openFile(), so zero bytes are downloaded.
 */
class DndDeferredRegistry(
  private val ttlMs: Long = DEFAULT_TTL_MS,
  private val openTimeoutMs: Long = DEFAULT_OPEN_TIMEOUT_MS,
  private val maxEntries: Int = MAX_ENTRIES,
) {
  companion object {
    const val DEFAULT_TTL_MS = 15L * 60L * 1000L
    const val DEFAULT_OPEN_TIMEOUT_MS = 5L * 60L * 1000L
    const val MAX_ENTRIES = 512
    private const val TOKEN_BYTES = 24
    private val TOKEN_PATTERN = Regex("^[0-9a-f]{48}$")
    private val HEX_CHARS = "0123456789abcdef".toCharArray()
  }

  data class Metadata(val displayName: String, val mime: String, val size: Long)

  private sealed class State {
    object Pending : State()
    data class Ready(val file: File) : State()
    data class Failed(val reason: String) : State()
  }

  private class Entry(
    val token: String,
    val key: String,
    val meta: Metadata,
    val expiresAtMs: Long,
    var state: State = State.Pending,
    var requested: Boolean = false,
    val latch: CountDownLatch = CountDownLatch(1),
  )

  private val random = SecureRandom()
  private val lock = Any()
  private val entries = LinkedHashMap<String, Entry>()

  fun isValidToken(token: String?): Boolean = token != null && TOKEN_PATTERN.matches(token)

  private fun toHex(bytes: ByteArray): String {
    val chars = CharArray(bytes.size * 2)
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xff
      chars[i * 2] = HEX_CHARS[v ushr 4]
      chars[i * 2 + 1] = HEX_CHARS[v and 0x0f]
    }
    return String(chars)
  }

  private fun generateTokenLocked(): String {
    val bytes = ByteArray(TOKEN_BYTES)
    while (true) {
      random.nextBytes(bytes)
      val token = toHex(bytes)
      if (!entries.containsKey(token)) return token
    }
  }

  private fun evictExpiredLocked(nowMs: Long) {
    val expired = ArrayList<Entry>()
    val iter = entries.entries.iterator()
    while (iter.hasNext()) {
      val e = iter.next().value
      if (nowMs >= e.expiresAtMs) {
        expired.add(e)
        iter.remove()
      }
    }
    for (e in expired) {
      if (e.state is State.Pending) {
        e.state = State.Failed("期限切れです")
        e.latch.countDown()
      }
    }
    while (entries.size >= maxEntries) {
      val first = entries.entries.iterator().next()
      val e = first.value
      entries.remove(first.key)
      if (e.state is State.Pending) {
        e.state = State.Failed("期限切れです")
        e.latch.countDown()
      }
    }
  }

  fun register(
    key: String,
    rawName: String?,
    rawMime: String?,
    size: Long,
    nowMs: Long = System.currentTimeMillis(),
  ): String {
    val name = DndRules.sanitizeFileName(rawName)
    val mime = rawMime?.trim()?.takeIf { it.isNotEmpty() && !it.endsWith("/*") } ?: "application/octet-stream"
    val safeSize = if (size >= 0L) size else -1L
    synchronized(lock) {
      evictExpiredLocked(nowMs)
      val token = generateTokenLocked()
      entries[token] = Entry(
        token = token,
        key = key,
        meta = Metadata(displayName = name, mime = mime, size = safeSize),
        expiresAtMs = nowMs + ttlMs,
      )
      return token
    }
  }

  fun removeTokens(tokens: Collection<String>) {
    val cancelled = ArrayList<Entry>()
    synchronized(lock) {
      for (t in tokens) {
        val e = entries.remove(t) ?: continue
        if (e.state is State.Pending) {
          e.state = State.Failed("取り消しました")
          cancelled.add(e)
        }
      }
    }
    for (e in cancelled) e.latch.countDown()
  }

  fun queryMeta(token: String?, nowMs: Long = System.currentTimeMillis()): Metadata? {
    if (!isValidToken(token)) return null
    synchronized(lock) {
      evictExpiredLocked(nowMs)
      return entries[token]?.meta
    }
  }

  /**
   * Resolve a read-only file for [token], triggering [onRequest] at most once and blocking
   * the calling binder thread until [provide] supplies the file, fails, or times out.
   */
  fun openOrAwait(
    token: String?,
    mode: String,
    rootCanonical: String,
    nowMs: Long = System.currentTimeMillis(),
    onTimeout: (token: String, key: String) -> Unit = { _, _ -> },
    onRequest: (token: String, key: String) -> Unit,
  ): File {
    if (mode != "r") throw FileNotFoundException("読み取りのみ対応しています")
    if (!isValidToken(token)) throw FileNotFoundException("無効な指定です")
    val entry: Entry
    val shouldRequest: Boolean
    synchronized(lock) {
      evictExpiredLocked(nowMs)
      val found = entries[token] ?: throw FileNotFoundException("期限切れまたは見つかりません")
      when (val st = found.state) {
        is State.Ready -> return validatedFile(st.file, rootCanonical)
        is State.Failed -> throw FileNotFoundException(st.reason)
        is State.Pending -> {
          entry = found
          shouldRequest = !found.requested
          if (shouldRequest) found.requested = true
        }
      }
    }
    if (shouldRequest) {
      onRequest(entry.token, entry.key)
    }
    val finished = try {
      entry.latch.await(openTimeoutMs, TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      throw FileNotFoundException("取り消しました")
    }
    if (!finished) {
      val timedOut = synchronized(lock) {
        if (entry.state is State.Pending) {
          entry.state = State.Failed("時間切れです")
          entry.latch.countDown()
          true
        } else {
          false
        }
      }
      if (timedOut) onTimeout(entry.token, entry.key)
      throw FileNotFoundException("時間切れです")
    }
    val finalState = synchronized(lock) { entry.state }
    return when (finalState) {
      is State.Ready -> validatedFile(finalState.file, rootCanonical)
      is State.Failed -> throw FileNotFoundException(finalState.reason)
      is State.Pending -> throw FileNotFoundException("準備できませんでした")
    }
  }

  private fun validatedFile(file: File, rootCanonical: String): File {
    val canonical = try {
      file.canonicalPath
    } catch (_: Exception) {
      throw FileNotFoundException("ファイルを読めません")
    }
    if (!file.exists() || !file.isFile || !DndRules.isSafeOutgoingFile(canonical, rootCanonical)) {
      throw FileNotFoundException("ファイルを読めません")
    }
    return file
  }

  fun provide(token: String?, file: File?, rootCanonical: String, error: String?): Boolean {
    if (!isValidToken(token)) return false
    val entry: Entry
    synchronized(lock) {
      entry = entries[token] ?: return false
      if (entry.state !is State.Pending) return false
      entry.state = if (file != null) {
        val valid = try {
          file.exists() && file.isFile && DndRules.isSafeOutgoingFile(file.canonicalPath, rootCanonical)
        } catch (_: Exception) {
          false
        }
        if (valid) State.Ready(file) else State.Failed("ファイルを読めません")
      } else {
        State.Failed(error?.takeIf { it.isNotBlank() } ?: "取得できませんでした")
      }
    }
    entry.latch.countDown()
    return true
  }

  fun failAll(reason: String) {
    val list: List<Entry>
    synchronized(lock) {
      list = entries.values.toList()
      entries.clear()
      for (e in list) {
        if (e.state is State.Pending) {
          e.state = State.Failed(reason)
        }
      }
    }
    for (e in list) e.latch.countDown()
  }
}
