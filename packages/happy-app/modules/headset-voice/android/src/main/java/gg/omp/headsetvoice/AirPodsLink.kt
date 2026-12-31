package gg.omp.headsetvoice

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothSocket
import android.os.ParcelUuid
import android.util.Log
import org.lsposed.hiddenapibypass.HiddenApiBypass
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Listens for stem holds on AirPods over Apple's accessory protocol.
 *
 * AirPods report presses on an L2CAP channel (PSM 0x1001) and accept one
 * client at a time, so LibrePods or CAPod must not be connected. Once an app
 * asks for holds, the AirPods stop acting on them, so this class also cycles
 * the noise control modes for the stem that is not used for voice.
 */
@SuppressLint("MissingPermission")
internal class AirPodsLink(
  private val voiceStem: () -> Stem,
  private val onHold: () -> Unit,
  private val onSqueeze: (count: Int) -> Unit,
  private val onState: (State, String?) -> Unit,
) {
  enum class Stem(val code: Byte) { LEFT(0x01), RIGHT(0x02) }
  enum class State { DISCONNECTED, CONNECTING, CONNECTED, FAILED }

  private val worker = Executors.newSingleThreadScheduledExecutor { Thread(it, "airpods-link") }
  private val writer = Executors.newSingleThreadExecutor { Thread(it, "airpods-link-writer") }
  @Volatile private var target: BluetoothDevice? = null
  @Volatile private var socket: BluetoothSocket? = null
  private var failures = 0
  private var noiseMode: Byte = MODE_NOISE_CANCELLATION
  private var noiseCycle = CYCLE_DEFAULT

  fun connect(device: BluetoothDevice) {
    if (target?.address == device.address) return
    disconnect()
    target = device
    failures = 0
    worker.execute { run(device) }
  }

  fun disconnect() {
    target = null
    closeSocket()
  }

  fun release() {
    // Hand holds back to the AirPods so noise control works as before.
    val open = socket
    if (open != null) writer.execute { runCatching { open.outputStream.write(control(STEM_CONFIG, 0x00)) } }
    writer.execute { disconnect() }
    writer.shutdown()
    worker.shutdown()
  }

  /** While on, one and two squeezes come here instead of controlling playback. */
  fun catchSqueezes(on: Boolean) = send(control(STEM_CONFIG, if (on) HOLD_AND_SQUEEZE_BITS else HOLD_BIT))

  private fun run(device: BluetoothDevice) {
    if (target !== device) return
    onState(State.CONNECTING, null)
    try {
      val opened = openSocket(device)
      socket = opened
      opened.connect()
      send(HANDSHAKE)
      send(SET_FEATURES)
      send(REQUEST_NOTIFICATIONS)
      send(control(STEM_CONFIG, HOLD_BIT))
      failures = 0
      Log.i(TAG, "AirPods connected")
      onState(State.CONNECTED, null)
      read(opened)
    } catch (error: Exception) {
      Log.w(TAG, "AirPods link failed: ${error.message}")
      if (target === device) onState(State.FAILED, error.message)
    } finally {
      closeSocket()
    }
    if (target === device && !worker.isShutdown) {
      val delay = RETRY_SECONDS[minOf(failures, RETRY_SECONDS.lastIndex)]
      failures += 1
      worker.schedule({ run(device) }, delay, TimeUnit.SECONDS)
    }
  }

  private fun read(open: BluetoothSocket) {
    val buffer = ByteArray(1024)
    while (true) {
      val count = open.inputStream.read(buffer)
      if (count < 0) throw IOException("The AirPods closed the connection")
      handle(buffer.copyOf(count))
    }
  }

  private fun handle(packet: ByteArray) {
    if (packet.size < 8 || packet[0] != 0x04.toByte() || packet[2] != 0x04.toByte()) return
    when (packet[4]) {
      OP_STEM_PRESS -> when (packet[6]) {
        PRESS_HOLD -> {
          Log.i(TAG, "Stem hold: ${if (packet[7] == Stem.LEFT.code) "left" else "right"}")
          if (packet[7] == voiceStem().code) onHold() else cycleNoiseControl()
        }
        PRESS_ONCE, PRESS_TWICE -> {
          val count = if (packet[6] == PRESS_ONCE) 1 else 2
          Log.i(TAG, "Stem squeezed: $count")
          onSqueeze(count)
        }
        else -> Unit
      }
      OP_CONTROL -> when (packet[6]) {
        LISTENING_MODE -> noiseMode = packet[7]
        LISTENING_MODE_CYCLE -> noiseCycle = packet[7].toInt()
        else -> Unit
      }
      else -> Unit
    }
  }

  private fun cycleNoiseControl() {
    // Mode n is included in the cycle when bit n - 1 is set.
    val enabled = NOISE_MODES.filter { noiseCycle and (1 shl (it - 1)) != 0 }
    if (enabled.isEmpty()) return
    val next = enabled[(enabled.indexOf(noiseMode) + 1) % enabled.size]
    noiseMode = next
    send(control(LISTENING_MODE, next))
  }

  private fun send(packet: ByteArray) {
    val open = socket ?: return
    writer.execute {
      runCatching { open.outputStream.write(packet) }.onFailure { Log.w(TAG, "Write failed: ${it.message}") }
    }
  }

  private fun closeSocket() {
    runCatching { socket?.close() }
    socket = null
  }

  /**
   * Android's public API opens L2CAP sockets only for Bluetooth LE, and AirPods
   * use classic Bluetooth. The constructor for those is blocked for apps, so this
   * lifts the block for that class in this process. Its parameters changed
   * between releases, so the known forms are tried in turn.
   */
  private fun openSocket(device: BluetoothDevice): BluetoothSocket {
    HiddenApiBypass.addHiddenApiExemptions("Landroid/bluetooth/BluetoothSocket;")
    val uuid = ParcelUuid(SERVICE_UUID)
    @Suppress("DEPRECATION") val adapter = BluetoothAdapter.getDefaultAdapter()
    val forms = listOf(
      listOf(adapter, device, TYPE_L2CAP, true, true, PSM, uuid),
      listOf(device, TYPE_L2CAP, true, true, PSM, uuid),
      listOf(device, TYPE_L2CAP, -1, true, true, PSM, uuid),
    )
    var last: Exception? = null
    for (arguments in forms) {
      try {
        val types = arguments.map { it::class.javaPrimitiveType ?: it.javaClass }.toTypedArray()
        val constructor = BluetoothSocket::class.java.getDeclaredConstructor(*types)
        constructor.isAccessible = true
        return constructor.newInstance(*arguments.toTypedArray()) as BluetoothSocket
      } catch (error: ReflectiveOperationException) {
        last = error
      }
    }
    throw IOException("This Android version blocks the Bluetooth connection AirPods use for stem holds (${last?.javaClass?.simpleName})", last)
  }

  companion object {
    private const val TAG = "HeadsetVoice"
    val SERVICE_UUID: java.util.UUID = java.util.UUID.fromString("74ec2172-0bad-4d01-8f77-997b2be0722a")
    private const val PSM = 0x1001
    private const val TYPE_L2CAP = 3
    private val RETRY_SECONDS = longArrayOf(2, 5, 15, 60)

    private const val OP_CONTROL: Byte = 0x09
    private const val OP_STEM_PRESS: Byte = 0x19
    private const val PRESS_HOLD: Byte = 0x08
    private const val PRESS_ONCE: Byte = 0x05
    private const val PRESS_TWICE: Byte = 0x06
    private const val LISTENING_MODE: Byte = 0x0D
    private const val LISTENING_MODE_CYCLE: Byte = 0x1A
    private const val STEM_CONFIG: Byte = 0x39
    private const val HOLD_BIT: Byte = 0x08
    private const val HOLD_AND_SQUEEZE_BITS: Byte = 0x0B

    private const val MODE_NOISE_CANCELLATION: Byte = 2
    private val NOISE_MODES = byteArrayOf(2, 3, 4, 1)
    /** Noise cancellation and transparency, used until the AirPods report their own cycle. */
    private const val CYCLE_DEFAULT = 0b0110

    private val HANDSHAKE = bytes(0x00, 0x00, 0x04, 0x00, 0x01, 0x00, 0x02, 0x00, 0, 0, 0, 0, 0, 0, 0, 0)
    private val SET_FEATURES = bytes(0x04, 0x00, 0x04, 0x00, 0x4D, 0x00, 0xD7, 0x00, 0, 0, 0, 0, 0, 0)
    private val REQUEST_NOTIFICATIONS = bytes(0x04, 0x00, 0x04, 0x00, 0x0F, 0x00, 0xFF, 0xFF, 0xFF, 0xFF)

    private fun bytes(vararg values: Int) = ByteArray(values.size) { values[it].toByte() }
    private fun control(setting: Byte, value: Byte) = byteArrayOf(0x04, 0x00, 0x04, 0x00, OP_CONTROL, 0x00, setting, value, 0, 0, 0)
  }
}
