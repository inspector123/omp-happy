package gg.omp.headsetvoice

import android.content.Context
import android.os.Build
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class HeadsetVoiceModule : Module() {
  private val context: Context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("HeadsetVoice")
    Events("onStatusChange")

    Constant("isSupported") { Build.VERSION.SDK_INT >= Build.VERSION_CODES.S }

    Function("getStatus") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) describe(HeadsetVoiceService.status) else emptyMap()
    }

    /** Turns voice on, or switches to this computer. Must run while the app is on screen, or Android withholds the microphone. */
    Function("start") { computer: ComputerRecord, stem: String ->
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        VoiceSettings(context).enable(computer, stem)
        HeadsetVoiceService.start(context)
      }
    }

    /** Makes another computer available without switching to it. */
    Function("addComputer") { computer: ComputerRecord ->
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && VoiceSettings(context).add(computer)) HeadsetVoiceService.start(context)
    }

    /** Starts again with the saved settings. Also needs the app on screen. */
    Function("resume") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && VoiceSettings(context).enabled) HeadsetVoiceService.start(context)
    }

    Function("stop") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        VoiceSettings(context).disable()
        HeadsetVoiceService.stop(context)
      }
    }

    Function("getSpeechRatePercent") { VoiceSettings(context).speechRatePercent }

    /** Takes effect with the next sentence. */
    Function("setSpeechRatePercent") { percent: Int -> VoiceSettings(context).speechRatePercent = percent }

    /** An OpenAI voice name, or an empty string for the phone's own voice. */
    Function("getVoice") { VoiceSettings(context).voice.orEmpty() }

    /** Also says [sample] with it while voice control is on. */
    Function("setVoice") { voice: String, sample: String ->
      VoiceSettings(context).voice = voice
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) HeadsetVoiceService.preview(context, sample)
    }

    Function("getAlwaysPhoneMicrophone") { VoiceSettings(context).alwaysPhoneMicrophone }

    /** Takes effect with the next conversation. */
    Function("setAlwaysPhoneMicrophone") { on: Boolean -> VoiceSettings(context).alwaysPhoneMicrophone = on }

    Function("hold") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) HeadsetVoiceService.hold(context)
    }

    OnStartObserving {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        HeadsetVoiceService.onStatus = { sendEvent("onStatusChange", describe(it)) }
      }
    }

    OnStopObserving {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) HeadsetVoiceService.onStatus = null
    }
  }

  private fun describe(status: HeadsetVoiceService.Status): Map<String, Any?> = mapOf(
    "running" to status.running,
    "microphone" to status.microphone,
    "airPods" to status.airPods,
    "airPodsError" to status.airPodsError,
    "computer" to status.computer,
    "workstation" to status.workstation,
    "lastError" to status.lastError,
  )
}
