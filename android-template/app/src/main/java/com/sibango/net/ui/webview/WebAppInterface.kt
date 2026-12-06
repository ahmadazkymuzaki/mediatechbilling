package com.sibango.net.ui.webview

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.sibango.net.BuildConfig
import com.sibango.net.MyFirebaseMessagingService
import com.sibango.net.R
import org.json.JSONObject
import java.util.UUID

class WebAppInterface(private val mContext: Context, private val webView: WebView) {

    companion object {
        private const val KEY_INSTALLATION_ID = "installation_id"

        fun getOrCreateInstallationId(context: Context): String {
            val prefs = context.getSharedPreferences(MyFirebaseMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
            var installId = prefs.getString(KEY_INSTALLATION_ID, null)
            if (installId.isNullOrBlank()) {
                installId = "and-" + UUID.randomUUID().toString()
                prefs.edit().putString(KEY_INSTALLATION_ID, installId).apply()
            }
            return installId
        }
    }

    @JavascriptInterface
    fun getInstallationId(): String {
        return getOrCreateInstallationId(mContext)
    }

    @JavascriptInterface
    fun getDeviceInfoJson(): String {
        val permState = resolveNotificationPermissionState()
        val firebaseProjId = try {
            FirebaseApp.getInstance().options.projectId ?: ""
        } catch (_: Exception) {
            ""
        }

        val json = JSONObject().apply {
            put("installation_id", getOrCreateInstallationId(mContext))
            put("device_name", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
            put("device_model", Build.MODEL ?: "Android")
            put("manufacturer", Build.MANUFACTURER ?: "Android")
            put("platform", "android")
            put("app_name", mContext.getString(R.string.app_name))
            put("package_name", mContext.packageName)
            put("app_version", BuildConfig.VERSION_NAME)
            put("notification_permission", permState)
            put("firebase_project_id", firebaseProjId)
        }
        return json.toString()
    }

    private fun resolveNotificationPermissionState(): String {
        if (!NotificationManagerCompat.from(mContext).areNotificationsEnabled()) {
            return "denied"
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                mContext,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            return if (granted) "granted" else "denied"
        }
        return "granted"
    }

    @JavascriptInterface
    fun getFCMToken() {
        FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
            if (!task.isSuccessful) {
                return@addOnCompleteListener
            }
            val token = task.result ?: return@addOnCompleteListener
            mContext.getSharedPreferences(MyFirebaseMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(MyFirebaseMessagingService.KEY_LAST_TOKEN, token)
                .apply()

            val quotedToken = JSONObject.quote(token)
            val quotedMeta = JSONObject.quote(getDeviceInfoJson())
            webView.post {
                webView.evaluateJavascript(
                    "if (typeof window.onTokenReceived === 'function') { window.onTokenReceived($quotedToken, $quotedMeta); }",
                    null
                )
            }
        }
    }

    @JavascriptInterface
    fun showNotification(title: String, message: String) {
        val notificationManager = mContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channelId = BuildConfig.NOTIF_CHANNEL_ID

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId,
                BuildConfig.NOTIF_CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            )
            notificationManager.createNotificationChannel(channel)
        }

        val notification = NotificationCompat.Builder(mContext, channelId)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(message)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .build()

        notificationManager.notify(System.currentTimeMillis().toInt(), notification)
    }
}
