package gg.omp.headsetvoice

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothClass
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
import android.net.Uri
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
  @Volatile private var computers: List<VoiceComputer> = emptyList()
  /** Hands-free profile, to see whether a car is connected. Null until Bluetooth answers. */
  @Volatile private var headset: BluetoothProfile? = null
  private var destroyed = false
  @Volatile private var replyListeners: List<ReplyListener> = emptyList()
  private val current: VoiceComputer?
    get() = settings.currentComputerId.let { id -> computers.firstOrNull { it.id == id } } ?: computers.firstOrNull()

  private val bluetoothChanges = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      val device = IntentCompat.getParcelableExtra(intent, BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java) ?: return
      if (!isAirPods(device)) return
      when (intent.getIntExtra(BluetoothProfile.EXTRA_STATE, BluetoothProfile.STATE_DISCONNECTED)) {
        BluetoothProfile.STATE_CONNECTED -> airPods.connect(device)
        BluetoothProfile.STATE_DISCONNECTED -> {
          airPods.disconnect()
          update { copy(airPods = "disconnected") }
        }
      }
    }
  }

  private val outputChanges = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = updateReplyListeners()
    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = updateReplyListeners()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    settings = VoiceSettings(this)
    audio = VoiceAudio(this, ::connectedCar)
    holdHeadsetProfile()
    wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "happy:voice")
    wakeLock.setReferenceCounted(false)
    session = VoiceSession(
      audio = audio,
      current = { current },
      voice = { settings.voice },
      onError = { message -> update { copy(lastError = message) } },
      catchSqueezes = { airPods.catchSqueezes(it) },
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
      onSqueeze = { session.onSqueeze(it) },
      onState = { state, error -> update { copy(airPods = state.name.lowercase(), airPodsError = error) } },
    )
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val selected = intent?.getStringExtra(EXTRA_COMPUTER)
    val preview = intent?.getStringExtra(EXTRA_PREVIEW)
    val command = intent?.getStringExtra(EXTRA_COMMAND)
    if (selected != null) settings.currentComputerId = selected
    if (intent?.action == ACTION_STOP || ((selected != null || preview != null || command != null) && !status.running)) {
      stopSelf()
      return START_NOT_STICKY
    }
    if (selected != null) {
      showCurrentComputer()
      return START_STICKY
    }
    if (preview != null) {
      session.preview(preview)
      return START_STICKY
    }
    if (command != null) {
      session.onCommand(VoiceSession.Command.valueOf(command))
      return START_STICKY
    }
    val firstStart = !status.running
    computers = settings.computers()
    if (!enterForeground()) {
      stopSelf()
      return START_NOT_STICKY
    }
    if (firstStart) {
      listen()
    } else {
      updateReplyListeners(restart = true)
      showCurrentComputer()
    }
    if (intent?.action == ACTION_HOLD) hold()
    return START_STICKY
  }

  override fun onDestroy() {
    if (status.running) {
      runCatching { unregisterReceiver(bluetoothChanges) }
      getSystemService(AudioManager::class.java).unregisterAudioDeviceCallback(outputChanges)
    }
    replyListeners.forEach(ReplyListener::cancel)
    replyListeners = emptyList()
    airPods.release()
    session.release()
    update { Status() }
    destroyed = true
    headset?.let { getSystemService(BluetoothManager::class.java)?.adapter?.closeProfileProxy(BluetoothProfile.HEADSET, it) }
    headset = null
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
    updateReplyListeners()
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

  private fun holdHeadsetProfile() {
    val adapter = getSystemService(BluetoothManager::class.java)?.adapter ?: return
    adapter.getProfileProxy(this, object : BluetoothProfile.ServiceListener {
      override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
        if (destroyed) adapter.closeProfileProxy(profile, proxy) else headset = proxy
      }

      override fun onServiceDisconnected(profile: Int) {
        headset = null
      }
    }, BluetoothProfile.HEADSET)
  }

  /** "hands-free car", "Android Auto" or null. Queries a content provider, so it runs on the session thread. */
  @SuppressLint("MissingPermission")
  private fun connectedCar(): String? = when {
    headset?.connectedDevices.orEmpty().any { it.bluetoothClass?.deviceClass in CAR_CLASSES } -> "hands-free car"
    isAndroidAutoRunning() -> "Android Auto"
    else -> null
  }

  /** Reads the provider that androidx.car.app.connection.CarConnection wraps. */
  private fun isAndroidAutoRunning(): Boolean = try {
    contentResolver.query(CAR_CONNECTION_URI, arrayOf(CAR_CONNECTION_STATE), null, null, null)?.use { cursor ->
      val column = cursor.getColumnIndex(CAR_CONNECTION_STATE)
      column >= 0 && cursor.moveToFirst() && cursor.getInt(column) == CAR_CONNECTION_PROJECTION
    } == true
  } catch (error: RuntimeException) {
    Log.w(TAG, "Could not ask Android Auto for its state: ${error.message}")
    false
  }

  @SuppressLint("MissingPermission")
  private fun isAirPods(device: BluetoothDevice): Boolean =
    device.uuids?.contains(ParcelUuid(AirPodsLink.SERVICE_UUID)) == true

  private fun showCurrentComputer() {
    val id = current?.id
    val link = replyListeners.firstOrNull { it.computer.id == id }?.link ?: "unknown"
    update { copy(computer = id, workstation = link) }
    getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification(status.microphone))
  }

  /** Keeps a connection to each computer open for replies while a headset is connected. */
  @Synchronized
  private fun updateReplyListeners(restart: Boolean = false) {
    val wanted = audio.hasHeadset()
    if (!wanted || restart) {
      replyListeners.forEach(ReplyListener::cancel)
      replyListeners = emptyList()
    }
    if (!wanted || replyListeners.isNotEmpty()) return
    session.onHeadsetReturned()
    replyListeners = computers.map(::ReplyListener)
    replyListeners.forEach(Thread::start)
  }

  private inner class ReplyListener(val computer: VoiceComputer) : Thread("voice-replies-${computer.name}") {
    @Volatile private var cancelled = false
    @Volatile var link = "unknown"
      private set

    fun cancel() {
      cancelled = true
      interrupt()
    }

    override fun run() {
      val known = mutableSetOf<String>()
      while (!cancelled) {
        try {
          // The events request stays open for a while, so check the connection first.
          if (link != "connected") {
            computer.channel.hello()
            report("connected")
          }
          val events = computer.channel.waitForEvents(known)
          if (cancelled) return
          events.filter { known.add(it.id) }.forEach { session.announce(it, computer) }
          known.retainAll(events.map { it.id }.toSet())
        } catch (error: InterruptedException) {
          return
        } catch (error: Exception) {
          report("unreachable")
          try {
            sleep(REPLY_RETRY_MS)
          } catch (interrupted: InterruptedException) {
            return
          }
        }
      }
    }

    private fun report(value: String) {
      if (cancelled) return
      link = value
      if (computer.id == current?.id) update { copy(workstation = value) }
    }
  }

  private fun enterForeground(): Boolean {
    val connected = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
    if (hasPermission(Manifest.permission.RECORD_AUDIO)) {
      try {
        startForeground(NOTIFICATION_ID, notification(true), connected or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        update { copy(running = true, microphone = true, computer = current?.id) }
        return true
      } catch (error: RuntimeException) {
        Log.w(TAG, "Started without the microphone: ${error.message}")
      }
    }
    return try {
      startForeground(NOTIFICATION_ID, notification(false), connected)
      update { copy(running = true, microphone = false, computer = current?.id) }
      true
    } catch (error: RuntimeException) {
      Log.w(TAG, "Could not start: ${error.message}")
      update { Status(lastError = error.message) }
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
    val currentComputer = current
    val builder = Notification.Builder(this, CHANNEL_ID)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle(if (currentComputer == null) "Headset voice" else "Headset voice on ${currentComputer.name}")
      .setContentText(if (microphone) "Hold your headset control to talk to a chat" else "Open Happy to turn the microphone back on")
      .setContentIntent(open)
      .setOngoing(true)
    if (currentComputer != null) {
      for (command in VoiceSession.Command.entries) {
        val intent = Intent(this, HeadsetVoiceService::class.java).putExtra(EXTRA_COMMAND, command.name)
        val run = PendingIntent.getService(this, COMMAND_REQUEST_CODE + command.ordinal, intent, PendingIntent.FLAG_IMMUTABLE)
        builder.addAction(Notification.Action.Builder(null, command.label, run).build())
      }
    }
    if (currentComputer != null && computers.size > 1) {
      val next = computers[(computers.indexOf(currentComputer) + 1) % computers.size]
      val select = PendingIntent.getService(this, 1, selectIntent(this, next.id), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      builder.addAction(Notification.Action.Builder(null, "Switch to ${next.name}", select).build())
    }
    return builder.build()
  }

  data class Status(
    val running: Boolean = false,
    val microphone: Boolean = false,
    val airPods: String = "disconnected",
    val airPodsError: String? = null,
    /** Id of the computer that new messages go to. */
    val computer: String? = null,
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
    private const val EXTRA_COMPUTER = "computer"
    private const val EXTRA_PREVIEW = "preview"
    private const val EXTRA_COMMAND = "command"
    private const val COMMAND_REQUEST_CODE = 10
    private val CAR_CLASSES = setOf(BluetoothClass.Device.AUDIO_VIDEO_CAR_AUDIO, BluetoothClass.Device.AUDIO_VIDEO_HANDSFREE)
    private val CAR_CONNECTION_URI: Uri = Uri.parse("content://androidx.car.app.connection")
    private const val CAR_CONNECTION_STATE = "CarConnectionState"
    private const val CAR_CONNECTION_PROJECTION = 2

    @Volatile var status = Status()
      private set(value) {
        field = value
        onStatus?.invoke(value)
      }
    @Volatile var onStatus: ((Status) -> Unit)? = null

    /** Several threads report changes, so each one builds on the latest status. */
    @Synchronized private fun update(change: Status.() -> Status) {
      status = status.change()
    }

    fun start(context: Context) = context.startForegroundService(Intent(context, HeadsetVoiceService::class.java))

    fun stop(context: Context) {
      if (status.running) context.startService(Intent(context, HeadsetVoiceService::class.java).setAction(ACTION_STOP))
    }

    private fun selectIntent(context: Context, computerId: String) =
      Intent(context, HeadsetVoiceService::class.java).putExtra(EXTRA_COMPUTER, computerId)

    /** Says a sentence with the chosen voice while voice control is on. */
    fun preview(context: Context, text: String) {
      if (status.running) context.startService(Intent(context, HeadsetVoiceService::class.java).putExtra(EXTRA_PREVIEW, text))
    }

    /** Acts as if the headset control was held. Starts the service when needed. */
    fun hold(context: Context) =
      context.startForegroundService(Intent(context, HeadsetVoiceService::class.java).setAction(ACTION_HOLD))
  }
}
