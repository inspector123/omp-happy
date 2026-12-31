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
  private val catchSqueezes: (Boolean) -> Unit,
  private val onError: (String?) -> Unit,
  private val whileAwake: (block: () -> Unit) -> Unit,
) {
  private enum class Phase { IDLE, RECORDING, THINKING, SPEAKING }

  /** Things the user can ask for without speaking. */
  enum class Command(val request: String, val label: String) {
    LAST_RESPONSE("replay", "Last response"),
    OVERVIEW("overview", "Overview"),
  }

  private val executor = Executors.newSingleThreadScheduledExecutor { Thread(it, "voice-session") }
  @Volatile private var phase = Phase.IDLE
  @Volatile private var held = false
  /** Set while a squeeze right after a hold can still pick a command. */
  @Volatile private var acceptsSqueeze = false
  @Volatile private var picked: Command? = null
  /** A second hold came right after the first. Without words in between it asks for the last response. */
  @Volatile private var heldAgain = false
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
      Phase.RECORDING -> {
        if (acceptsSqueeze) heldAgain = true
        audio.finishRecording()
      }
      Phase.SPEAKING -> {
        held = true
        audio.stopSpeaking()
      }
      Phase.THINKING -> if (acceptsSqueeze) {
        heldAgain = true
        audio.finishRecording()
      }
    }
  }

  /** Right after a hold, one squeeze plays the last response and two give an overview of the chats. */
  fun onSqueeze(count: Int) {
    if (!acceptsSqueeze) return
    picked = if (count == 1) Command.LAST_RESPONSE else Command.OVERVIEW
    audio.finishRecording()
  }

  /** The same from the notification, for headsets that only report a hold. */
  fun onCommand(command: Command) {
    if (phase != Phase.IDLE || audio.isInCall) return
    phase = Phase.THINKING
    executor.execute {
      guarded {
        val computer = current() ?: throw IllegalStateException("Voice is not set up. Open Happy.")
        audio.begin(withMicrophone = false)
        run(command, computer)
      }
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
          fetchSpeech(text, name, computer.channel)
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
    held = false
    picked = null
    heldAgain = false
    acceptsSqueeze = true
    catchSqueezes(true)
    val message = try {
      audio.begin(withMicrophone = true)
      phase = Phase.RECORDING
      audio.record(START_TIMEOUT_MS, readyTone = true)
    } finally {
      acceptsSqueeze = false
      catchSqueezes(false)
    }
    picked?.let { return run(it, computer) }
    if (message == null && heldAgain) return run(Command.LAST_RESPONSE, computer)
    var recording = message ?: return
    var answering: String? = null
    while (true) {
      phase = Phase.THINKING
      val result = channel.turn(recording, answering)
      // The noise of the second hold can pass for speech.
      if (answering == null && heldAgain && result.transcript.isEmpty()) return run(Command.LAST_RESPONSE, computer)
      say(result.say, synthesize(result.say, channel))
      val dialogId = result.dialogId
      if (result.next == "done" || dialogId == null) {
        // A hold during the answer cuts it off to say something else.
        if (held) converse(computer)
        return
      }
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
    if (held) converse(from)
  }

  private fun run(command: Command, computer: VoiceComputer) {
    phase = Phase.THINKING
    held = false
    val text = try {
      computer.channel.command(command.request)
    } catch (error: ComputerUnreachable) {
      throw error
    } catch (error: IOException) {
      throw IOException("${computer.name} couldn't do that. It may need the latest Happy.", error)
    }
    say(text, synthesize(text, computer.channel))
    if (held) converse(computer)
  }

  /** Null when the phone's own voice should be used, which also steps in when the computer cannot make speech. */
  private fun synthesize(text: String, channel: VoiceChannel): SpeechStream? {
    val name = voice()
    if (name == null || text.isBlank()) return null
    return try {
      fetchSpeech(text, name, channel)
    } catch (error: IOException) {
      Log.w(TAG, "Using the phone's voice: ${error.message}")
      null
    }
  }

  private fun fetchSpeech(text: String, voice: String, channel: VoiceChannel): SpeechStream =
    SpeechStream { onAudio -> channel.speech(text, voice, onAudio) }.start()

  private fun say(text: String, speech: SpeechStream?) {
    phase = Phase.SPEAKING
    if (speech != null) {
      try {
        audio.playSpeech(speech, expectedMs = text.length * 1000L / SPOKEN_CHARS_PER_SECOND)
        return
      } catch (error: IOException) {
        Log.w(TAG, "Starting over with the phone's voice: ${error.message}")
      }
    }
    audio.speak(text)
  }

  companion object {
    private const val TAG = "HeadsetVoice"
    private const val START_TIMEOUT_MS = 7_000L
    private const val OBJECTION_MS = 2_500L
    private const val CALL_RETRY_S = 30L
    private const val SPOKEN_CHARS_PER_SECOND = 15
  }
}
