package com.sibango.net

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.navigation.fragment.NavHostFragment
import com.sibango.net.databinding.ActivityMainBinding
import com.sibango.net.ui.webview.WebViewFragment

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding

    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        super.onCreate(savedInstanceState)
        ensureDefaultNotificationChannel()
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        forwardDeepLinkIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        forwardDeepLinkIntent(intent)
    }

    private fun ensureDefaultNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channel = NotificationChannel(
                BuildConfig.NOTIF_CHANNEL_ID,
                BuildConfig.NOTIF_CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Notifikasi layanan, pembayaran, dan operasional MediaTech Billing"
                enableVibration(true)
            }
            manager.createNotificationChannel(channel)
        }
    }

    private fun forwardDeepLinkIntent(incoming: Intent?) {
        val targetUrl = incoming?.getStringExtra("target_url") ?: incoming?.getStringExtra("url") ?: return
        val notifId = incoming?.getStringExtra("notification_id")
        val navHostFragment = supportFragmentManager.findFragmentById(R.id.nav_host_fragment_content_main) as? NavHostFragment
        val currentFragment = navHostFragment?.childFragmentManager?.fragments?.firstOrNull()
        if (currentFragment is WebViewFragment) {
            currentFragment.navigateFromNotification(targetUrl, notifId)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val navHostFragment = supportFragmentManager.findFragmentById(R.id.nav_host_fragment_content_main) as? NavHostFragment
        val currentFragment = navHostFragment?.childFragmentManager?.fragments?.getOrNull(0)
        if (currentFragment is WebViewFragment) {
            val webView = currentFragment.view?.findViewById<WebView>(R.id.webview)
            if (webView?.canGoBack() == true) {
                webView.goBack()
                return
            }
        }
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }
}
