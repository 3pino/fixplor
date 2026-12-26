package dev.fixplor.storage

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
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * ファイル操作のあいだ動かす前景サービス。アプリを離れても、操作（コピー・送受信など）が打ち切られないようにする。
 * 操作そのものは Rust が行う。タスクの一覧からアプリを消すと、サービスも終わる（stopWithTask）
 */
class FileOperationService : Service() {
  companion object {
    private const val TAG = "fixplor"
    private const val CHANNEL = "file-operations"
    private const val NOTIFICATION = 1
    private var active = 0
    /** startForeground を呼んだ。その前に stopService すると、Android がアプリを落とす */
    private var foreground = false

    /** 操作の始まりと終わりを数え、1 つでもあるあいだ動かす */
    @Synchronized
    fun set(context: Context, running: Boolean) {
      active = maxOf(0, active + if (running) 1 else -1)
      val intent = Intent(context, FileOperationService::class.java)
      try {
        if (running && active == 1) {
          ContextCompat.startForegroundService(context, intent)
        } else if (!running && active == 0 && foreground) {
          // まだ始まっていなければ、サービスが始まってから自分で終わる
          foreground = false
          context.stopService(intent)
        }
      } catch (e: Exception) {
        // アプリが前面に無いときは、始められない。操作は、サービスなしで続ける
        Log.w(TAG, "cannot change the file operation service", e)
      }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(CHANNEL, "ファイル操作", NotificationManager.IMPORTANCE_LOW)
      getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    val notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_notify_sync)
      .setContentTitle("ファイル操作中")
      .setContentIntent(open)
      .setOngoing(true)
      .build()
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      } else {
        startForeground(NOTIFICATION, notification)
      }
      synchronized(Companion) {
        foreground = true
        if (active == 0) stopSelf()
      }
    } catch (e: Exception) {
      Log.w(TAG, "cannot run in the foreground", e)
      stopSelf()
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    synchronized(Companion) { foreground = false }
    super.onDestroy()
  }

  /** Android 15 からの、dataSync の時間の上限。止めないと、アプリが落ちる */
  override fun onTimeout(startId: Int, fgsType: Int) {
    stopSelf()
  }
}
