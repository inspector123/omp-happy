package gg.omp.headsetvoice

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.PlaybackParams
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import androidx.annotation.RequiresApi
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Everything the headset hears or records. All calls block and run on the session thread.
 * [connectedCar] names the kind of car the phone is connected to, or returns null.
 */
@RequiresApi(Build.VERSION_CODES.S)
internal class VoiceAudio(private val context: Context, private val connectedCar: () -> String?) {
  enum class Tone(val notes: List<Pair<Double, Int>>) {
    READY(listOf(880.0 to 110)),
    SENT(listOf(660.0 to 80, 990.0 to 110)),
    FAILED(listOf(330.0 to 160, 247.0 to 220)),
    REPLY(listOf(784.0 to 120, 1047.0 to 200)),
    QUESTION(listOf(1047.0 to 110, 1047.0 to 110, 1319.0 to 220)),
  }

  private val manager = context.getSystemService(AudioManager::class.java)
  private var focus: AudioFocusRequest? = null
  @Volatile private var speechEngine: TextToSpeech? = null
  @Volatile private var speaking: CountDownLatch? = null
  @Volatile private var playing: SpeechStream? = null
  @Volatile private var finishRecording = false
  /** Checked at the start of each conversation or announcement. */
  @Volatile private var car: String? = null
  /** Chosen at the start of each conversation. */
  @Volatile private var phoneMicrophone = false

  val isOtherAudioPlaying: Boolean get() = manager.isMusicActive
  val isInCall: Boolean get() = focus == null && manager.mode != AudioManager.MODE_NORMAL

  fun hasHeadset(): Boolean = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { it.type in HEADSET_OUTPUTS }

  /** Pauses other audio and, for a conversation, switches the headset to its microphone. */
  fun begin(withMicrophone: Boolean) {
    finishRecording = false
    car = connectedCar()
    // In a car, a Bluetooth microphone makes Android report a call to the car.
    phoneMicrophone = withMicrophone && (car != null || VoiceSettings(context).alwaysPhoneMicrophone)
    if (focus == null) {
      val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
        .setAudioAttributes(attributes(withMicrophone && !phoneMicrophone))
        .build()
      manager.requestAudioFocus(request)
      focus = request
    }
    if (!withMicrophone) {
      if (car != null) Log.i(TAG, "In a car ($car), playing as media")
      return
    }
    if (phoneMicrophone) {
      Log.i(TAG, "Recording with the phone's microphone (${car ?: "setting"})")
      leaveCommunication()
      return
    }
    manager.mode = AudioManager.MODE_IN_COMMUNICATION
    val headset = manager.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it.type == AudioDeviceInfo.TYPE_BLE_HEADSET }
    if (headset == null || !manager.setCommunicationDevice(headset)) {
      Log.w(TAG, "No headset microphone; using the phone's")
      return
    }
    Log.i(TAG, "Recording with the headset microphone")
    val deadline = SystemClock.elapsedRealtime() + MIC_SWITCH_TIMEOUT_MS
    while (manager.communicationDevice?.id != headset.id && SystemClock.elapsedRealtime() < deadline) Thread.sleep(20)
  }

  /** Gives audio back, so whatever was playing resumes. */
  fun end() {
    leaveCommunication()
    focus?.let(manager::abandonAudioFocusRequest)
    focus = null
  }

  private fun leaveCommunication() {
    if (manager.mode != AudioManager.MODE_IN_COMMUNICATION) return
    manager.clearCommunicationDevice()
    manager.mode = AudioManager.MODE_NORMAL
  }

  /** Ends the current recording as if the user had stopped talking. */
  fun finishRecording() {
    finishRecording = true
  }

  /**
   * Records until the user pauses. Returns a WAV file, or null when nobody
   * spoke within [startTimeoutMs]. With [readyTone] the tone plays only once
   * sound arrives from the microphone, so the first word is not cut off.
   */
  @SuppressLint("MissingPermission")
  fun record(startTimeoutMs: Long, readyTone: Boolean): ByteArray? {
    val minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val recorder = AudioRecord.Builder()
      .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
      .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_IN_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
      .setBufferSizeInBytes(max(minimum, SAMPLE_RATE))
      .build()
    if (phoneMicrophone) {
      manager.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }?.let(recorder::setPreferredDevice)
    }
    try {
      recorder.startRecording()
      val frame = ShortArray(FRAME_SAMPLES)
      awaitMicrophone(recorder, frame)
      if (finishRecording) return null
      // Android mutes the microphone of a service that it restarted in the background.
      if (recorder.activeRecordingConfiguration?.isClientSilenced == true) {
        throw IllegalStateException("Android turned the microphone off. Open Happy once.")
      }
      if (readyTone) {
        play(Tone.READY)
        // Drop what was captured while the tone played.
        while (recorder.read(frame, 0, frame.size, AudioRecord.READ_NON_BLOCKING) > 0) Unit
      }
      return capture(recorder, frame, startTimeoutMs)
    } finally {
      runCatching { recorder.stop() }
      recorder.release()
      finishRecording = false
    }
  }

  private fun awaitMicrophone(recorder: AudioRecord, frame: ShortArray) {
    val deadline = SystemClock.elapsedRealtime() + MIC_START_TIMEOUT_MS
    while (SystemClock.elapsedRealtime() < deadline) {
      val count = recorder.read(frame, 0, frame.size)
      if (count < 0) throw IllegalStateException("The microphone is not available ($count)")
      if ((0 until count).any { frame[it].toInt() != 0 }) return
    }
  }

  private fun capture(recorder: AudioRecord, frame: ShortArray, startTimeoutMs: Long): ByteArray? {
    val recording = ByteArrayOutputStream()
    val lead = ArrayDeque<ByteArray>()
    val detector = SpeechDetector()
    var heardSpeech = false
    var speechMs = 0L
    var silenceMs = 0L
    var elapsedMs = 0L
    while (elapsedMs < MAX_RECORDING_MS) {
      val count = recorder.read(frame, 0, frame.size)
      if (count <= 0) break
      val bytes = ByteBuffer.allocate(count * 2).order(ByteOrder.LITTLE_ENDIAN).also { buffer -> repeat(count) { buffer.putShort(frame[it]) } }.array()
      elapsedMs += FRAME_MS
      val loud = detector.isLoud(frame, count)
      if (!heardSpeech) {
        lead.addLast(bytes)
        if (lead.size > LEAD_FRAMES) lead.removeFirst()
        if (detector.hasSpeechStarted) {
          heardSpeech = true
          speechMs = START_LOUD_FRAMES * FRAME_MS
          lead.forEach(recording::write)
        } else if (elapsedMs >= startTimeoutMs || finishRecording) {
          return null
        }
        continue
      }
      recording.write(bytes)
      if (loud) speechMs += FRAME_MS
      silenceMs = if (loud) 0 else silenceMs + FRAME_MS
      if (finishRecording) break
      if (silenceMs < END_SILENCE_MS) continue
      if (speechMs >= MIN_SPEECH_MS || elapsedMs >= startTimeoutMs) break
      // That was a cough or a bump. Keep waiting for words.
      Log.i(TAG, "Ignored a $speechMs ms noise (${detector.levels})")
      heardSpeech = false
      speechMs = 0
      silenceMs = 0
      recording.reset()
      lead.clear()
      detector.restart()
    }
    val accepted = heardSpeech && speechMs >= MIN_SPEECH_MS
    Log.i(TAG, "Recorded $elapsedMs ms, $speechMs ms of speech, accepted=$accepted (${detector.levels})")
    return if (accepted) wav(recording.toByteArray()) else null
  }

  fun play(tone: Tone) {
    // A chime for a reply while other audio plays comes without [begin].
    if (focus == null) car = connectedCar()
    val samples = tone.notes.flatMap { (frequency, durationMs) ->
      val count = TONE_RATE * durationMs / 1000
      List(count) { index ->
        // A short fade at each end avoids clicks.
        val fade = minOf(1.0, index / FADE_SAMPLES, (count - index) / FADE_SAMPLES)
        (sin(2 * PI * frequency * index / TONE_RATE) * fade * TONE_LEVEL * Short.MAX_VALUE).toInt().toShort()
      }
    }.toShortArray()
    val track = AudioTrack.Builder()
      .setAudioAttributes(attributes(manager.mode == AudioManager.MODE_IN_COMMUNICATION))
      .setAudioFormat(AudioFormat.Builder().setSampleRate(TONE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
      .setTransferMode(AudioTrack.MODE_STATIC)
      .setBufferSizeInBytes(samples.size * 2)
      .build()
    track.write(samples, 0, samples.size)
    track.play()
    Thread.sleep(samples.size * 1000L / TONE_RATE + TONE_TAIL_MS)
    track.release()
  }

  /**
   * Plays speech from the computer while it arrives and waits for the end.
   * [stopSpeaking] cuts it short. Throws when the speech broke off.
   */
  fun playSpeech(speech: SpeechStream, expectedMs: Long) {
    val rate = VoiceSettings(context).speechRatePercent / 100f
    // Some voices arrive only as fast as they are spoken. To be played faster they need a head start.
    val headStartMs = MIN_HEAD_START_MS + max(0L, (expectedMs * (1 - 1 / rate)).toLong())
    val done = CountDownLatch(1)
    playing = speech
    speaking = done
    val minimum = AudioTrack.getMinBufferSize(SpeechStream.SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val track = AudioTrack.Builder()
      .setAudioAttributes(attributes(manager.mode == AudioManager.MODE_IN_COMMUNICATION))
      .setAudioFormat(AudioFormat.Builder().setSampleRate(SpeechStream.SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
      .setTransferMode(AudioTrack.MODE_STREAM)
      .setBufferSizeInBytes(max(minimum * 2, SPEECH_BUFFER_BYTES))
      .build()
    try {
      track.playbackParams = PlaybackParams().setSpeed(rate).setPitch(1f)
      // Without this, nothing plays until the whole buffer is full.
      track.setStartThresholdInFrames(START_FRAMES)
      val waiting = ArrayDeque<ByteArray>()
      var frames = 0
      var started = false
      while (true) {
        val pcm = speech.next()
        if (pcm != null) {
          waiting += pcm
          frames += pcm.size / 2
          if (!started && frames * 1000L / SpeechStream.SAMPLE_RATE < headStartMs) continue
        }
        if (!started) track.play()
        started = true
        while (waiting.isNotEmpty()) if (!write(track, waiting.removeFirst(), done)) return
        if (pcm == null) break
      }
      // A last piece shorter than the start threshold would otherwise stay silent.
      if (!write(track, ByteArray(START_FRAMES * 2), done)) return
      val left = frames - track.playbackHeadPosition
      val deadline = SystemClock.elapsedRealtime() + (left * 1000L / SpeechStream.SAMPLE_RATE / rate).toLong() + SPEECH_SLACK_MS
      while (track.playbackHeadPosition < frames && SystemClock.elapsedRealtime() < deadline) {
        if (done.await(SPEECH_POLL_MS, TimeUnit.MILLISECONDS)) return
      }
    } finally {
      speaking = null
      playing = null
      speech.cancel()
      track.release()
    }
  }

  /** Writes in short pieces, so speech stops quickly. Returns false once it was stopped. */
  private fun write(track: AudioTrack, pcm: ByteArray, done: CountDownLatch): Boolean {
    var offset = 0
    while (offset < pcm.size) {
      if (done.count == 0L) return false
      val written = track.write(pcm, offset, minOf(SPEECH_PIECE_BYTES, pcm.size - offset))
      if (written <= 0) throw IllegalStateException("The speech cannot be played ($written)")
      offset += written
    }
    return true
  }

  /** Speaks with the phone's own voice and waits for the end. [stopSpeaking] cuts it short. */
  fun speak(text: String) {
    if (text.isBlank()) return
    val engine = speechEngine ?: startSpeechEngine() ?: return
    val done = CountDownLatch(1)
    speaking = done
    engine.setSpeechRate(VoiceSettings(context).speechRatePercent / 100f)
    engine.setAudioAttributes(attributes(manager.mode == AudioManager.MODE_IN_COMMUNICATION))
    engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(utteranceId: String?) = Unit
      override fun onDone(utteranceId: String?) = done.countDown()
      override fun onStop(utteranceId: String?, interrupted: Boolean) = done.countDown()
      @Deprecated("Deprecated in Java") override fun onError(utteranceId: String?) = done.countDown()
      override fun onError(utteranceId: String?, errorCode: Int) = done.countDown()
    })
    if (engine.speak(text, TextToSpeech.QUEUE_FLUSH, Bundle(), UUID.randomUUID().toString()) == TextToSpeech.SUCCESS) {
      done.await(SPEECH_TIMEOUT_S, TimeUnit.SECONDS)
    }
    speaking = null
  }

  /** Returns true when something was being said. */
  fun stopSpeaking(): Boolean {
    val current = speaking ?: return false
    speechEngine?.stop()
    playing?.cancel()
    current.countDown()
    return true
  }

  fun release() {
    stopSpeaking()
    end()
    speechEngine?.shutdown()
    speechEngine = null
  }

  private fun startSpeechEngine(): TextToSpeech? {
    val ready = CountDownLatch(1)
    var status = TextToSpeech.ERROR
    val engine = TextToSpeech(context) { result ->
      status = result
      ready.countDown()
    }
    ready.await(10, TimeUnit.SECONDS)
    if (status != TextToSpeech.SUCCESS) {
      Log.w(TAG, "Text to speech is not available")
      engine.shutdown()
      return null
    }
    speechEngine = engine
    return engine
  }

  /** In a car, media takes the same path as music. */
  private fun attributes(conversation: Boolean): AudioAttributes = AudioAttributes.Builder()
    .setUsage(
      when {
        conversation -> AudioAttributes.USAGE_VOICE_COMMUNICATION
        car != null -> AudioAttributes.USAGE_MEDIA
        else -> AudioAttributes.USAGE_ASSISTANT
      },
    )
    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
    .build()

  private fun wav(pcm: ByteArray): ByteArray = ByteBuffer.allocate(44 + pcm.size).order(ByteOrder.LITTLE_ENDIAN).apply {
    put("RIFF".toByteArray()); putInt(36 + pcm.size); put("WAVEfmt ".toByteArray())
    putInt(16); putShort(1); putShort(1); putInt(SAMPLE_RATE); putInt(SAMPLE_RATE * 2); putShort(2); putShort(16)
    put("data".toByteArray()); putInt(pcm.size); put(pcm)
  }.array()

  /** Loudness detector that follows the background noise level. */
  private class SpeechDetector {
    private var noise = 150.0
    private var peak = 0.0
    private val recent = ArrayDeque<Boolean>()

    /** Speech has begun once enough of the last half second was loud. A single click never gets there. */
    val hasSpeechStarted: Boolean get() = recent.count { it } >= START_LOUD_FRAMES
    val levels: String get() = "noise ${noise.toInt()}, peak ${peak.toInt()}"

    fun restart() = recent.clear()

    fun isLoud(frame: ShortArray, count: Int): Boolean {
      var sum = 0.0
      for (index in 0 until count) sum += frame[index].toDouble() * frame[index]
      val level = sqrt(sum / count)
      val loud = level > max(MIN_SPEECH_LEVEL, noise * SPEECH_RATIO)
      // Falls quickly to a quieter background and rises slowly, so speech does not raise it much.
      val rate = if (level < noise) 0.2 else 1 - exp(-FRAME_MS / 4000.0)
      noise += (level - noise) * rate
      peak = max(peak, level)
      recent.addLast(loud)
      if (recent.size > RECENT_FRAMES) recent.removeFirst()
      return loud
    }
  }

  companion object {
    private const val TAG = "HeadsetVoice"
    private const val SAMPLE_RATE = 16_000
    private const val FRAME_MS = 20L
    private const val FRAME_SAMPLES = SAMPLE_RATE * 20 / 1000
    /** Kept from before speech was detected, so soft first sounds are not lost. */
    private const val LEAD_FRAMES = 40
    private const val END_SILENCE_MS = 1_600L
    private const val MAX_RECORDING_MS = 60_000L
    private const val MIC_SWITCH_TIMEOUT_MS = 4_000L
    private const val MIC_START_TIMEOUT_MS = 3_000L
    private const val MIN_SPEECH_LEVEL = 260.0
    private const val SPEECH_RATIO = 3.0
    private const val RECENT_FRAMES = 25
    private const val START_LOUD_FRAMES = 8
    /** "No" takes about 250 ms. Shorter sounds are not words. */
    private const val MIN_SPEECH_MS = 220L
    private const val TONE_RATE = 48_000
    private const val TONE_LEVEL = 0.22
    private const val FADE_SAMPLES = 480.0
    private const val TONE_TAIL_MS = 60L
    private const val SPEECH_TIMEOUT_S = 90L
    /** Two seconds of speech. */
    private const val SPEECH_BUFFER_BYTES = SpeechStream.SAMPLE_RATE * 2 * 2
    private const val SPEECH_PIECE_BYTES = 4_800
    private const val START_FRAMES = 2_400
    private const val MIN_HEAD_START_MS = 200L
    private const val SPEECH_POLL_MS = 30L
    private const val SPEECH_SLACK_MS = 3_000L
    private val HEADSET_OUTPUTS = setOf(
      AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET,
    )
  }
}
