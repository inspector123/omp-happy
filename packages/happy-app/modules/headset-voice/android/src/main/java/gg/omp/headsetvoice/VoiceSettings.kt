package gg.omp.headsetvoice

import android.content.Context
import android.util.Base64
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import org.json.JSONArray
import org.json.JSONObject

/** A computer's voice server, as the app received it over the encrypted machine connection. */
class ComputerRecord : Record {
  @Field val id: String = ""
  @Field val name: String = ""
  @Field val urls: List<String> = emptyList()
  /** Base64 */
  @Field val key: String = ""
}

internal class VoiceComputer(val id: String, val name: String, val channel: VoiceChannel)

/** What the phone app handed over. Kept so the service can start without the app's JavaScript. */
internal class VoiceSettings(context: Context) {
  private val store = context.getSharedPreferences("headset-voice", Context.MODE_PRIVATE)

  val enabled: Boolean get() = store.getBoolean("enabled", false)

  val voiceStem: AirPodsLink.Stem
    get() = if (store.getString("stem", "right") == "left") AirPodsLink.Stem.LEFT else AirPodsLink.Stem.RIGHT

  /** Computer that new messages go to. */
  var currentComputerId: String?
    get() = store.getString("computer", null)
    set(value) = store.edit().putString("computer", value).apply()

  /** 100 is the voice's normal speed. Replaces the phone's own text-to-speech speed, which other apps share. */
  var speechRatePercent: Int
    get() = store.getInt("speech-rate-percent", 100)
    set(value) = store.edit().putInt("speech-rate-percent", value).apply()

  /** An OpenAI voice, or null for the phone's own. */
  var voice: String?
    get() = store.getString("voice", DEFAULT_VOICE)!!.ifEmpty { null }
    set(value) = store.edit().putString("voice", value.orEmpty()).apply()

  /** Records with the phone's microphone even without a car. */
  var alwaysPhoneMicrophone: Boolean
    get() = store.getBoolean("always-phone-microphone", false)
    set(value) = store.edit().putBoolean("always-phone-microphone", value).apply()

  fun enable(computer: ComputerRecord, stem: String) {
    add(computer)
    store.edit().putString("computer", computer.id).putString("stem", stem).putBoolean("enabled", true).apply()
  }

  /** Adds or updates a computer. Returns false when nothing changed. The first one becomes the current one. */
  fun add(computer: ComputerRecord): Boolean {
    val entry = JSONObject().put("id", computer.id).put("name", computer.name).put("urls", JSONArray(computer.urls)).put("key", computer.key)
    val saved = savedComputers()
    val index = saved.indexOfFirst { it.getString("id") == computer.id }
    if (index >= 0 && saved[index].toString() == entry.toString()) return false
    val updated = if (index >= 0) saved.toMutableList().also { it[index] = entry } else saved + entry
    store.edit().putString("computers", JSONArray(updated).toString()).apply()
    if (currentComputerId == null) currentComputerId = computer.id
    return true
  }

  fun disable() {
    val speechRate = speechRatePercent
    val chosenVoice = voice
    val phoneMicrophone = alwaysPhoneMicrophone
    store.edit().clear().apply()
    speechRatePercent = speechRate
    voice = chosenVoice
    alwaysPhoneMicrophone = phoneMicrophone
  }

  fun computers(): List<VoiceComputer> = savedComputers().map { entry ->
    val urls = entry.getJSONArray("urls")
    val name = entry.getString("name")
    val key = Base64.decode(entry.getString("key"), Base64.DEFAULT)
    VoiceComputer(entry.getString("id"), name, VoiceChannel(name, List(urls.length(), urls::getString), key))
  }

  private companion object {
    const val DEFAULT_VOICE = "marin"
  }

  private fun savedComputers(): List<JSONObject> {
    val saved = JSONArray(store.getString("computers", "[]"))
    return List(saved.length(), saved::getJSONObject)
  }
}
