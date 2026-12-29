package gg.omp.headsetvoice

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.IBinder
import android.os.ParcelUuid
import android.os.PowerManager
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat

/**
 * Catches headset holds and runs voice conversations with the phone locked.
 *
 * Android lets a background service use the microphone only when it was
 * started while the app was on screen. After a reboot the service therefore
 * waits until Happy is opened once.
 */
@RequiresApi(Build.VERSION_CODES.S)
class HeadsetVoiceService : Service() {
  private lateinit var settings: VoiceSettings
  private lateinit var session: VoiceSession
  private lateinit var audio: VoiceAudio
  private lateinit var airPods: AirPodsLink
  private lateinit var wakeLock: PowerManager.WakeLock
  @Volatile private var channel: VoiceChannel? = null
  @Volatile private var replies: Thread? = null

  private val bluetoothChanges = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      val device = IntentCompat.getParcelableExtra(intent, BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java) ?: return
      if (!isAirPods(device)) return
      when (intent.getIntExtra(BluetoothProfile.EXTRA_STATE, BluetoothProfile.STATE_DISCONNECTED)) {
        BluetoothProfile.STATE_CONNECTED -> airPods.connect(device)
        BluetoothProfile.STATE_DISCONNECTED -> {
          airPods.disconnect()
          status = status.copy(airPods = "disconnected")
        }
      }
    }
  }

  private val outputChanges = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = updateReplyListener()
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = updateReplyListener()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    settings = VoiceSettings(this)
    audio = VoiceAudio(this)
    wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "happy:voice")
    wakeLock.setReferenceCounted(false)
    session = VoiceSession(
      audio = audio,
      channel = { channel },
      onError = { status = status.copy(lastError = it) },
      whileAwake = { block ->
        wakeLock.acquire(WAKE_LOCK_MS)
        try {
          block()
        } finally {
          wakeLock.release()
        }
      },
    )
    airPods = AirPodsLink(
      voiceStem = { settings.voiceStem },
      onHold = ::hold,
      onState = { state, error -> status = status.copy(airPods = state.name.lowercase(), airPodsError = error) },
    )
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopSelf()
      return START_NOT_STICKY
    }
    val firstStart = !status.running
    if (!enterForeground()) {
      stopSelf()
      return START_NOT_STICKY
    }
    channel = settings.createChannel()
    if (firstStart) listen() else updateReplyListener(restart = true)
    if (intent?.action == ACTION_HOLD) hold()
    return START_STICKY
  }

  override fun onDestroy() {
    if (status.running) {
      runCatching { unregisterReceiver(bluetoothChanges) }
      getSystemService(AudioManager::class.java).unregisterAudioDeviceCallback(outputChanges)
    }
    replies?.interrupt()
    replies = null
    airPods.release()
    session.release()
    status = Status()
    super.onDestroy()
  }

  private fun hold() {
    if (!status.microphone) {
      Log.w(TAG, "Hold ignored: the microphone is off until Happy is opened")
      return
    }
    session.onHold()
  }

  private fun listen() {
    ContextCompat.registerReceiver(this, bluetoothChanges, IntentFilter(BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED), ContextCompat.RECEIVER_EXPORTED)
    getSystemService(AudioManager::class.java).registerAudioDeviceCallback(outputChanges, null)
    connectAirPods()
    updateReplyListener()
  }

  @SuppressLint("MissingPermission")
  private fun connectAirPods() {
    val adapter = getSystemService(BluetoothManager::class.java)?.adapter ?: return
    adapter.getProfileProxy(this, object : BluetoothProfile.ServiceListener {
      override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
        proxy.connectedDevices.firstOrNull(::isAirPods)?.let(airPods::connect)
        adapter.closeProfileProxy(profile, proxy)
      }

      override fun onServiceDisconnected(profile: Int) = Unit
    }, BluetoothProfile.A2DP)
  }

  @SuppressLint("MissingPermission")
  private fun isAirPods(device: BluetoothDevice): Boolean =
    device.uuids?.contains(ParcelUuid(AirPodsLink.SERVICE_UUID)) == true

  /** Keeps a connection open for replies while a headset is connected. */
  @Synchronized
  private fun updateReplyListener(restart: Boolean = false) {
    val wanted = channel != null && audio.hasHeadset()
    if (replies != null && (!wanted || restart)) {
      replies?.interrupt()
      replies = null
    }
    if (!wanted || replies != null) return
    session.onHeadsetReturned()
    replies = Thread({ receiveReplies() }, "voice-replies").also(Thread::start)
  }

  private fun receiveReplies() {
    val known = mutableSetOf<String>()
    while (replies === Thread.currentThread()) {
      try {
        val channel = channel ?: return
        // The events request stays open for a while, so check the connection first.
        if (status.workstation != "connected") {
          channel.hello()
          status = status.copy(workstation = "connected")
        }
        val events = channel.waitForEvents(known)
        if (replies !== Thread.currentThread()) return
        events.filter { known.add(it.id) }.forEach(session::announce)
        known.retainAll(events.map { it.id }.toSet())
      } catch (error: InterruptedException) {
        return
      } catch (error: Exception) {
        status = status.copy(workstation = "unreachable")
        try {
          Thread.sleep(REPLY_RETRY_MS)
        } catch (interrupted: InterruptedException) {
          return
        }
      }
    }
  }

  private fun enterForeground(): Boolean {
    val connected = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
    if (hasPermission(Manifest.permission.RECORD_AUDIO)) {
      try {
        startForeground(NOTIFICATION_ID, notification(true), connected or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        status = status.copy(running = true, microphone = true)
        return true
      } catch (error: RuntimeException) {
        Log.w(TAG, "Started without the microphone: ${error.message}")
      }
    }
    return try {
      startForeground(NOTIFICATION_ID, notification(false), connected)
      status = status.copy(running = true, microphone = false)
      true
    } catch (error: RuntimeException) {
      Log.w(TAG, "Could not start: ${error.message}")
      status = Status(lastError = error.message)
      false
    }
  }

  private fun hasPermission(name: String) = checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED

  private fun notification(microphone: Boolean): Notification {
    val manager = getSystemService(NotificationManager::class.java)
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, "Headset voice", NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) },
    )
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    return Notification.Builder(this, CHANNEL_ID)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle("Headset voice")
      .setContentText(if (microphone) "Hold your headset control to talk to a chat" else "Open Happy to turn the microphone back on")
      .setContentIntent(open)
      .setOngoing(true)
      .build()
  }

  data class Status(
    val running: Boolean = false,
    val microphone: Boolean = false,
    val airPods: String = "disconnected",
    val airPodsError: String? = null,
    val workstation: String = "unknown",
    val lastError: String? = null,
  )

  companion object {
    private const val TAG = "HeadsetVoice"
    private const val CHANNEL_ID = "headset-voice"
    private const val NOTIFICATION_ID = 40010
    private const val WAKE_LOCK_MS = 5 * 60_000L
    private const val REPLY_RETRY_MS = 15_000L
    private const val ACTION_STOP = "gg.omp.headsetvoice.STOP"
    private const val ACTION_HOLD = "gg.omp.headsetvoice.HOLD"

    @Volatile var status = Status()
      private set(value) {
        field = value
        onStatus?.invoke(value)
      }
    @Volatile var onStatus: ((Status) -> Unit)? = null

    fun start(context: Context) = context.startForegroundService(Intent(context, HeadsetVoiceService::class.java))

    fun stop(context: Context) {
      if (status.running) context.startService(Intent(context, HeadsetVoiceService::class.java).setAction(ACTION_STOP))
    }

    /** Acts as if the headset control was held. Starts the service when needed. */
    fun hold(context: Context) =
      context.startForegroundService(Intent(context, HeadsetVoiceService::class.java).setAction(ACTION_HOLD))
  }
}
