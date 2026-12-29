package gg.omp.headsetvoice

import android.app.Activity
import android.os.Build
import android.os.Bundle

/** Invisible. Turns the headset voice button into a hold and closes at once. */
class VoiceCommandActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && VoiceSettings(this).enabled) {
      HeadsetVoiceService.hold(this)
    } else {
      packageManager.getLaunchIntentForPackage(packageName)?.let(::startActivity)
    }
    finish()
  }
}
