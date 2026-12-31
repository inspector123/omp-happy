package gg.omp.headsetvoice

import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Runs spoken conversations and announces replies, one thing at a time. */
@RequiresApi(Build.VERSION_CODES.S)
internal class VoiceSession(
  private val audio: VoiceAudio,
  private val current: () -> VoiceComputer?,
  /** The chosen OpenAI voice, or null for the phone's own. */
  private val voice: () -> String?,
  private val onError: (String?) -> Unit,
  private val whileAwake: (block: () -> Unit) -> Unit,
) {
  private enum class Phase { IDLE, RECORDING, THINKING, SPEAKING }

  private val executor = Executors.newSingleThreadScheduledExecutor { Thread(it, "voice-session") }
  @Volatile private var phase = Phase.IDLE
  @Volatile private var held = false
  /** Replies that were announced with a chime and wait for "read it". */
  private val announced = mutableSetOf<String>()

  /** Starts a message, ends the one being spoken, or cuts off speech to answer it. */
  fun onHold() {
    when (phase) {
      Phase.IDLE -> {
        if (audio.isInCall) return
        phase = Phase.THINKING
        executor.execute { guarded { converse(current() ?: throw IllegalStateException("Voice is not set up. Open Happy.")) } }
      }
      Phase.RECORDING -> audio.finishRecording()
      Phase.SPEAKING -> {
        held = true
        audio.stopSpeaking()
      }
      Phase.THINKING -> Unit
    }
  }

  fun announce(event: VoiceEvent, from: VoiceComputer) {
    executor.execute { guarded { deliver(event, from) } }
  }

  /** Lets the user hear the chosen voice. Unlike a reply, it reports a failure instead of using the phone's voice. */
  fun preview(text: String) {
    if (phase == Phase.SPEAKING) audio.stopSpeaking()
    executor.execute {
      guarded {
        val computer = current()
        val name = voice()
        val speech = if (computer == null || name == null) null else try {
          computer.channel.speech(text, name)
        } catch (error: ComputerUnreachable) {
          throw error
        } catch (error: IOException) {
          throw IOException("${computer.name} can't use this voice. Update Happy there and check its OpenAI key.", error)
        }
        audio.begin(withMicrophone = false)
        say(text, speech)
      }
    }
  }

  /** Forgets earlier chimes, so waiting replies are announced again when the headset returns. */
  fun onHeadsetReturned() {
    executor.execute { announced.clear() }
  }

  fun release() {
    executor.shutdownNow()
    audio.release()
  }

  private fun guarded(block: () -> Unit) = whileAwake {
    try {
      block()
      onError(null)
    } catch (error: Exception) {
      Log.w(TAG, "Voice session failed", error)
      onError(error.message)
      runCatching {
        audio.begin(withMicrophone = false)
        audio.play(VoiceAudio.Tone.FAILED)
        val text = if (error is ComputerUnreachable) error.message.orEmpty() else "That didn't work. ${error.message.orEmpty()}"
        say(text, speech = null)
      }
    } finally {
      audio.end()
      phase = Phase.IDLE
    }
  }

  private fun converse(computer: VoiceComputer) {
    val channel = computer.channel
    audio.begin(withMicrophone = true)
    phase = Phase.RECORDING
    var recording = audio.record(START_TIMEOUT_MS, readyTone = true) ?: return
    var answering: String? = null
    while (true) {
      phase = Phase.THINKING
      val result = channel.turn(recording, answering)
      say(result.say, synthesize(result.say, channel))
      val dialogId = result.dialogId
      if (result.next == "done" || dialogId == null) return
      if (result.next == "commit") return commit(channel, dialogId)
      // A question waits for an answer. A confirmation only leaves a moment to object.
      val isQuestion = result.next == "listen"
      val listen = isQuestion || held
      held = false
      phase = Phase.RECORDING
      val answer = audio.record(if (listen) START_TIMEOUT_MS else OBJECTION_MS, readyTone = listen)
      if (answer == null) {
        // Holding during a confirmation and then saying nothing drops the message.
        if (listen) return
        return commit(channel, dialogId)
      }
      recording = answer
      answering = dialogId
    }
  }

  private fun commit(channel: VoiceChannel, dialogId: String) {
    phase = Phase.THINKING
    // Reopening a chat can take several seconds, so let the video go on meanwhile.
    audio.end()
    val error = channel.commit(dialogId)
    if (error != null) throw IllegalStateException(error)
    audio.play(VoiceAudio.Tone.SENT)
  }

  private fun deliver(event: VoiceEvent, from: VoiceComputer) {
    if (event.id in announced) return
    if (audio.isInCall) {
      executor.schedule({ guarded { deliver(event, from) } }, CALL_RETRY_S, TimeUnit.SECONDS)
      return
    }
    announced += event.id
    if (audio.isOtherAudioPlaying) {
      audio.play(if (event.kind == "question") VoiceAudio.Tone.QUESTION else VoiceAudio.Tone.REPLY)
      return
    }
    val text = if (from.id == current()?.id) event.say else "On ${from.name}. ${event.say}"
    val speech = synthesize(text, from.channel)
    audio.begin(withMicrophone = false)
    audio.play(if (event.kind == "question") VoiceAudio.Tone.QUESTION else VoiceAudio.Tone.REPLY)
    held = false
    say(text, speech)
    from.channel.markHeard(event.id)
    // A hold during the reply cuts it off to answer.
    if (held) {
      held = false
      converse(from)
    }
  }

  /** Null when the phone's own voice should be used, which also steps in when the computer cannot make speech. */
  private fun synthesize(text: String, channel: VoiceChannel): ByteArray? {
    val name = voice()
    if (name == null || text.isBlank()) return null
    return try {
      channel.speech(text, name)
    } catch (error: IOException) {
      Log.w(TAG, "Using the phone's voice: ${error.message}")
      null
    }
  }

  private fun say(text: String, speech: ByteArray?) {
    phase = Phase.SPEAKING
    if (speech == null) audio.speak(text) else audio.playSpeech(speech)
  }

  companion object {
    private const val TAG = "HeadsetVoice"
    private const val START_TIMEOUT_MS = 7_000L
    private const val OBJECTION_MS = 2_500L
    private const val CALL_RETRY_S = 30L
  }
}
