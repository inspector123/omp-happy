package gg.omp.headsetvoice

import java.io.IOException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * Speech that can be played while it still arrives. [fetch] runs on its own
 * thread, hands over 24 kHz mono 16-bit PCM, and stops when told `false`.
 */
internal class SpeechStream(private val fetch: (onAudio: (ByteArray) -> Boolean) -> Unit) {
  private sealed interface Piece
  private class Audio(val pcm: ByteArray) : Piece
  private class End(val error: Exception?) : Piece

  private val pieces = LinkedBlockingQueue<Piece>()
  private var first: Piece? = null
  @Volatile private var cancelled = false

  /** Starts fetching and returns once there is something to play. Throws when there is not. */
  fun start(): SpeechStream {
    thread(name = "voice-speech") {
      val end = try {
        fetch { pcm ->
          if (!cancelled) pieces.put(Audio(pcm))
          !cancelled
        }
        End(null)
      } catch (error: Exception) {
        End(error)
      }
      pieces.put(end)
    }
    try {
      val piece = take()
      if (piece is End) throw piece.error ?: IOException("The voice said nothing")
      first = piece
    } catch (error: Exception) {
      cancelled = true
      throw error
    }
    return this
  }

  /** The next piece, or null at the end. Throws when the speech broke off. */
  fun next(): ByteArray? {
    if (cancelled) return null
    val piece = first ?: take()
    first = null
    return when (piece) {
      is Audio -> piece.pcm
      is End -> if (piece.error == null || cancelled) null else throw piece.error
    }
  }

  /** Makes [next] return null at once. */
  fun cancel() {
    cancelled = true
    pieces.put(End(null))
  }

  private fun take(): Piece = pieces.poll(STALL_SECONDS, TimeUnit.SECONDS) ?: throw IOException("The voice stopped arriving")

  companion object {
    const val SAMPLE_RATE = 24_000
    private const val STALL_SECONDS = 15L
  }
}
