package gg.omp.headsetvoice

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

internal data class TurnResult(val transcript: String, val say: String, val next: String, val dialogId: String?)
internal data class VoiceEvent(val id: String, val kind: String, val name: String, val say: String)

/**
 * Encrypted requests to the voice server on a computer. The message
 * format is described in `packages/happy-cli/src/voice/voiceChannel.ts`.
 */
internal class VoiceChannel(private val computerName: String, private val urls: List<String>, key: ByteArray) {
  private val key = SecretKeySpec(key, "AES")
  private val random = SecureRandom()
  /** Address that answered last. Tried first, so a home or Tailscale switch costs one timeout. */
  @Volatile private var preferred = urls.firstOrNull()

  /** Returns when the computer answered, and throws when it did not. */
  fun hello() {
    request(JSONObject().put("type", "hello"), timeoutMs = SHORT_TIMEOUT_MS)
  }

  fun turn(wav: ByteArray, answering: String?): TurnResult {
    val header = JSONObject().put("type", "turn")
    if (answering != null) header.put("answering", answering)
    val answer = request(header, wav, TURN_TIMEOUT_MS).header
    return TurnResult(
      transcript = answer.optString("transcript"),
      say = answer.optString("say"),
      next = answer.getString("next"),
      dialogId = answer.optString("dialogId").ifEmpty { null },
    )
  }

  /** Returns what went wrong, in words, or null. */
  fun commit(dialogId: String): String? {
    val answer = request(JSONObject().put("type", "commit").put("dialogId", dialogId), timeoutMs = COMMIT_TIMEOUT_MS).header
    return if (answer.isNull("error")) null else answer.getString("error")
  }

  /** Asks for something by name, such as "replay" or "overview", instead of sending a recording. */
  fun command(name: String): String =
    request(JSONObject().put("type", "command").put("command", name), timeoutMs = TURN_TIMEOUT_MS).header.getString("say")

  fun waitForEvents(known: Collection<String>): List<VoiceEvent> {
    val answer = request(JSONObject().put("type", "events").put("known", JSONArray(known)), timeoutMs = EVENTS_TIMEOUT_MS)
    val events = answer.header.getJSONArray("events")
    return List(events.length()) { index ->
      val event = events.getJSONObject(index)
      VoiceEvent(event.getString("id"), event.getString("kind"), event.getString("name"), event.getString("say"))
    }
  }

  fun markHeard(eventId: String) {
    request(JSONObject().put("type", "heard").put("eventId", eventId), timeoutMs = SHORT_TIMEOUT_MS)
  }

  /** Reads a text aloud with an OpenAI voice. Returns 24 kHz mono 16-bit PCM. */
  fun speech(text: String, voice: String): ByteArray =
    request(JSONObject().put("type", "speak").put("text", text).put("voice", voice), timeoutMs = SPEECH_TIMEOUT_MS).body

  private class Answer(val header: JSONObject, val body: ByteArray)

  private fun request(header: JSONObject, body: ByteArray = ByteArray(0), timeoutMs: Int): Answer {
    val id = UUID.randomUUID().toString()
    header.put("id", id).put("sentAt", System.currentTimeMillis())
    val sealed = seal(header, body)
    var failure: IOException? = null
    for (url in listOfNotNull(preferred) + urls.filter { it != preferred }) {
      val connection = URL(url).openConnection() as HttpURLConnection
      try {
        connection.connectTimeout = CONNECT_TIMEOUT_MS
        connection.readTimeout = timeoutMs
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setFixedLengthStreamingMode(sealed.size)
        try {
          connection.connect()
        } catch (error: IOException) {
          // Nothing was sent yet, so the next address can be tried safely.
          failure = error
          continue
        }
        connection.outputStream.use { it.write(sealed) }
        if (connection.responseCode != 200) throw IOException("$computerName refused the request (${connection.responseCode})")
        val answer = open(connection.inputStream.use { it.readBytes() })
        if (answer.header.optString("id") != id) throw IOException("The answer belongs to another request")
        preferred = url
        if (answer.header.has("failed")) throw IOException(answer.header.getString("failed"))
        return answer
      } finally {
        connection.disconnect()
      }
    }
    throw ComputerUnreachable(computerName, failure)
  }

  private fun seal(header: JSONObject, body: ByteArray): ByteArray {
    val json = header.toString().toByteArray()
    val nonce = ByteArray(NONCE_BYTES).also(random::nextBytes)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(TAG_BITS, nonce))
    cipher.updateAAD("request".toByteArray())
    val plain = ByteArrayOutputStream(4 + json.size + body.size)
    DataOutputStream(plain).apply { writeInt(json.size); write(json); write(body) }
    return nonce + cipher.doFinal(plain.toByteArray())
  }

  private fun open(sealed: ByteArray): Answer {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 0, NONCE_BYTES))
    cipher.updateAAD("response".toByteArray())
    val plain = cipher.doFinal(sealed, NONCE_BYTES, sealed.size - NONCE_BYTES)
    val length = ByteBuffer.wrap(plain).int
    return Answer(JSONObject(String(plain, 4, length)), plain.copyOfRange(4 + length, plain.size))
  }

  companion object {
    private const val NONCE_BYTES = 12
    private const val TAG_BITS = 128
    private const val CONNECT_TIMEOUT_MS = 2_500
    private const val SHORT_TIMEOUT_MS = 10_000
    private const val TURN_TIMEOUT_MS = 60_000
    private const val COMMIT_TIMEOUT_MS = 60_000
    private const val SPEECH_TIMEOUT_MS = 12_000
    /** The server holds an events request for 25 seconds. */
    private const val EVENTS_TIMEOUT_MS = 40_000
  }
}

internal class ComputerUnreachable(name: String, cause: Throwable?) : IOException("I can't reach $name.", cause)
