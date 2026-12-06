package com.sibango.net

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.Collections
import java.util.LinkedHashMap

class MyFirebaseMessagingService : FirebaseMessagingService() {

    companion object {
        const val CHANNEL_ID = "sibango_fcm_notifications"
        const val PREFS_NAME = "mediatech_fcm_prefs"
        const val KEY_LAST_TOKEN = "last_fcm_token"
        const val KEY_TOKEN_UPDATED_AT = "token_updated_at"
        const val ACTION_TOKEN_REFRESHED = "com.sibango.net.ACTION_FCM_TOKEN_REFRESHED"

        // Bounded LRU set to prevent duplicate foreground notifications for the same notification_id
        private val recentNotificationIds: MutableSet<String> = Collections.synchronizedSet(
            Collections.newSetFromMap(object : LinkedHashMap<String, Boolean>(64, 0.75f, true) {
                override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?): Boolean {
                    return size > 50
                }
            })
        )
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        val data = remoteMessage.data
        val notifId = data["notification_id"] ?: remoteMessage.messageId
        if (!notifId.isNullOrBlank()) {
            if (!recentNotificationIds.add(notifId)) {
                Log.d("FCM", "Duplicate notification skipped: $notifId")
                return
            }
        }

        val title = remoteMessage.notification?.title
            ?: data["title"]
            ?: getString(R.string.app_name)
        val body = remoteMessage.notification?.body
            ?: data["body"]
            ?: data["message"]
            ?: ""
        val targetUrl = data["target_url"] ?: data["url"]

        if (title.isNotBlank() || body.isNotBlank()) {
            showNotification(title, body, targetUrl, notifId)
        }
    }

    override fun onNewToken(token: String) {
        Log.d("FCM", "FCM token refreshed (length=${token.length})")
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString(KEY_LAST_TOKEN, token)
            .putLong(KEY_TOKEN_UPDATED_AT, System.currentTimeMillis())
            .apply()

        // Notify active WebViewFragment immediately so refreshed token is pushed to backend
        val refreshIntent = Intent(ACTION_TOKEN_REFRESHED).apply {
            setPackage(packageName)
            putExtra("token", token)
        }
        sendBroadcast(refreshIntent)
    }

    private fun showNotification(title: String, message: String, targetUrl: String?, notificationId: String?) {
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) {
            return
        }

        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            if (!targetUrl.isNullOrBlank()) putExtra("target_url", targetUrl)
            if (!notificationId.isNullOrBlank()) putExtra("notification_id", notificationId)
        }

        val reqCode = (notificationId?.hashCode() ?: System.currentTimeMillis().toInt()) and 0x7fffffff
        val pendingIntent = PendingIntent.getActivity(
            this,
            reqCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val channelId = BuildConfig.NOTIF_CHANNEL_ID
        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId,
                BuildConfig.NOTIF_CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Notifikasi tagihan, pembayaran, dan operasional MediaTech Billing"
            }
            notificationManager.createNotificationChannel(channel)
        }

        val notificationBuilder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(pendingIntent)

        notificationManager.notify(reqCode, notificationBuilder.build())
    }
}
