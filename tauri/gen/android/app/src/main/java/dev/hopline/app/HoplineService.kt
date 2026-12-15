// Keeps Hopline's SSH connections and tunnels running while it is in the background.
// Android stops network work of apps in the background; a foreground service with a
// notification is how an app says the person is using it. The Rust SSH core tells the
// plugin how many tunnels and sessions are open (backgroundUpdate); the service runs while
// there is at least one, and its notification's "Stop all" closes everything.
package dev.hopline.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

class HoplineService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    val manager = getSystemService(NotificationManager::class.java)
    val channel = NotificationChannel(CHANNEL, "Background connections", NotificationManager.IMPORTANCE_LOW)
    channel.description = "Shown while SSH tunnels or sessions keep running with Hopline in the background."
    channel.setShowBadge(false)
    manager.createNotificationChannel(channel)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // Android requires startForeground soon after startForegroundService, on every path.
    goForeground()
    if (intent?.action == ACTION_STOP) {
      try {
        HoplineNative.stopAll()
      } catch (error: UnsatisfiedLinkError) {
        Log.w(TAG, "The SSH core is not loaded; nothing to stop.")
      }
      synchronized(Companion) { tunnels = 0; sessions = 0 }
      finish()
      return START_NOT_STICKY
    }
    synchronized(Companion) {
      if (tunnels + sessions == 0) {
        finish()
        return START_NOT_STICKY
      }
      running = this
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    synchronized(Companion) { if (running === this) running = null }
    super.onDestroy()
  }

  private fun goForeground() {
    val notification = notification(this)
    if (Build.VERSION.SDK_INT >= 34) {
      startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    } else {
      startForeground(NOTIFICATION, notification)
    }
  }

  private fun finish() {
    synchronized(Companion) { if (running === this) running = null }
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
  }

  fun refresh() {
    getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification(this))
  }

  companion object {
    private const val TAG = "HoplineService"
    const val CHANNEL = "hopline.background"
    const val NOTIFICATION = 1
    const val ACTION_STOP = "dev.hopline.app.STOP_ALL"
    private var running: HoplineService? = null
    private var tunnels = 0
    private var sessions = 0

    fun text(tunnels: Int, sessions: Int): String =
      "Hopline: $tunnels tunnel${if (tunnels == 1) "" else "s"}, $sessions session${if (sessions == 1) "" else "s"}"

    private fun notification(context: Context): Notification {
      val (t, s) = synchronized(Companion) { tunnels to sessions }
      val open = PendingIntent.getActivity(
        context, 0,
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
      val stop = PendingIntent.getService(
        context, 1,
        Intent(context, HoplineService::class.java).setAction(ACTION_STOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
      val builder = Notification.Builder(context, CHANNEL)
        .setSmallIcon(R.drawable.ic_stat_hopline)
        .setContentTitle(text(t, s))
        .setContentText("Running in the background. Stop all closes them.")
        .setContentIntent(open)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setCategory(Notification.CATEGORY_SERVICE)
        .addAction(Notification.Action.Builder(null, "Stop all", stop).build())
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
      }
      return builder.build()
    }

    /** The SSH core's counts changed: start, refresh or stop the service. */
    fun update(context: Context, tunnels: Int, sessions: Int) {
      val service = synchronized(Companion) {
        this.tunnels = tunnels
        this.sessions = sessions
        running
      }
      if (tunnels + sessions == 0) {
        service?.finish()
        return
      }
      if (service != null) {
        service.refresh()
        return
      }
      try {
        context.startForegroundService(Intent(context, HoplineService::class.java))
      } catch (error: RuntimeException) {
        // Android refuses to start a foreground service from the background (a tunnel
        // started there); the connection still runs while Hopline is open.
        Log.w(TAG, "Could not start the background service", error)
      }
    }
  }
}

/** Rust functions in libhopline_shell.so, already loaded by the activity. */
object HoplineNative {
  @JvmStatic external fun stopAll()
}
