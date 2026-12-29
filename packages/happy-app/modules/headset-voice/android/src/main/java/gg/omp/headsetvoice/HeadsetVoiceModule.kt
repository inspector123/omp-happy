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

    /** Must run while the app is on screen, or Android withholds the microphone. */
    Function("start") { urls: List<String>, key: String, stem: String ->
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        VoiceSettings(context).save(urls, key, stem)
        HeadsetVoiceService.start(context)
      }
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
    "workstation" to status.workstation,
    "lastError" to status.lastError,
  )
}
