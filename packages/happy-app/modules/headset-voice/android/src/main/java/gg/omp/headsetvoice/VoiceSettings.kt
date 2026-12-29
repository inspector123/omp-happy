package gg.omp.headsetvoice

import android.content.Context
import android.util.Base64
import org.json.JSONArray

/** What the phone app handed over. Kept so the service can start without the app's JavaScript. */
internal class VoiceSettings(context: Context) {
  private val store = context.getSharedPreferences("headset-voice", Context.MODE_PRIVATE)

  val enabled: Boolean get() = store.getBoolean("enabled", false)
  val voiceStem: AirPodsLink.Stem
    get() = if (store.getString("stem", "right") == "left") AirPodsLink.Stem.LEFT else AirPodsLink.Stem.RIGHT

  fun save(urls: List<String>, key: String, stem: String) {
    store.edit().putString("urls", JSONArray(urls).toString()).putString("key", key).putString("stem", stem).putBoolean("enabled", true).apply()
  }

  fun disable() {
    store.edit().clear().apply()
  }

  fun createChannel(): VoiceChannel? {
    val key = store.getString("key", null) ?: return null
    val urls = JSONArray(store.getString("urls", "[]"))
    return VoiceChannel(List(urls.length(), urls::getString), Base64.decode(key, Base64.DEFAULT))
  }
}
