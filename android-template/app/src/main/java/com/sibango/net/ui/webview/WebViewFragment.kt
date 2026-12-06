package com.sibango.net.ui.webview

import android.Manifest
import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.fragment.app.Fragment
import com.sibango.net.BuildConfig
import com.sibango.net.MyFirebaseMessagingService
import com.sibango.net.databinding.FragmentWebviewBinding
import org.json.JSONObject

class WebViewFragment : Fragment() {

    private var _binding: FragmentWebviewBinding? = null
    private val binding get() = _binding!!

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var webAppInterface: WebAppInterface? = null
    private var lastAttemptedUrl: String = BuildConfig.BASE_URL

    private val tokenRefreshReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val newToken = intent?.getStringExtra("token") ?: return
            pushTokenToWebView(newToken)
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val data = result.data?.data
        val results = if (data != null) arrayOf(data) else null
        filePathCallback?.onReceiveValue(results)
        filePathCallback = null
    }

    private val requestPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { _ ->
        webAppInterface?.getFCMToken()
    }

    override fun onCreateView(
        inflater: LayoutInflater,
        container: ViewGroup?,
        savedInstanceState: Bundle?
    ): View {
        _binding = FragmentWebviewBinding.inflate(inflater, container, false)
        return binding.root
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)

        checkAndRequestPermissions()
        setupWebView()

        val initialTarget = activity?.intent?.getStringExtra("target_url")
            ?: activity?.intent?.getStringExtra("url")
        val initialNotifId = activity?.intent?.getStringExtra("notification_id")
        if (!initialTarget.isNullOrBlank()) {
            navigateFromNotification(initialTarget, initialNotifId)
        }
    }

    override fun onResume() {
        super.onResume()
        val filter = IntentFilter(MyFirebaseMessagingService.ACTION_TOKEN_REFRESHED)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requireContext().registerReceiver(tokenRefreshReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            requireContext().registerReceiver(tokenRefreshReceiver, filter)
        }
        webAppInterface?.getFCMToken()
    }

    override fun onPause() {
        super.onPause()
        try {
            requireContext().unregisterReceiver(tokenRefreshReceiver)
        } catch (_: Exception) {}
    }

    fun navigateFromNotification(targetPathOrUrl: String, notificationId: String?) {
        val wv = _binding?.webview ?: return
        val baseUri = Uri.parse(BuildConfig.BASE_URL)
        val origin = "${baseUri.scheme}://${baseUri.authority}"
        var resolved = if (targetPathOrUrl.startsWith("http://") || targetPathOrUrl.startsWith("https://")) {
            targetPathOrUrl
        } else if (targetPathOrUrl.startsWith("/")) {
            "$origin$targetPathOrUrl"
        } else {
            "$origin/$targetPathOrUrl"
        }

        if (!notificationId.isNullOrBlank()) {
            val sep = if (resolved.contains("?")) "&" else "?"
            resolved = "${resolved}${sep}fcm_nid=${Uri.encode(notificationId)}"
        }
        lastAttemptedUrl = resolved
        wv.loadUrl(resolved)
    }

    private fun pushTokenToWebView(token: String) {
        val wv = _binding?.webview ?: return
        val metaJson = webAppInterface?.getDeviceInfoJson() ?: "{}"
        val qTok = JSONObject.quote(token)
        val qMeta = JSONObject.quote(metaJson)
        wv.post {
            wv.evaluateJavascript(
                "if (typeof window.onTokenReceived === 'function') { window.onTokenReceived($qTok, $qMeta); }",
                null
            )
        }
    }

    private fun checkAndRequestPermissions() {
        val permissionsNeeded = mutableListOf(
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO,
            Manifest.permission.ACCESS_FINE_LOCATION
        )

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            permissionsNeeded.add(Manifest.permission.READ_MEDIA_IMAGES)
            permissionsNeeded.add(Manifest.permission.READ_MEDIA_VIDEO)
            permissionsNeeded.add(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            permissionsNeeded.add(Manifest.permission.READ_EXTERNAL_STORAGE)
        }

        val permissionsToRequest = permissionsNeeded.filter {
            ContextCompat.checkSelfPermission(requireContext(), it) != PackageManager.PERMISSION_GRANTED
        }.toTypedArray()

        if (permissionsToRequest.isNotEmpty()) {
            requestPermissionLauncher.launch(permissionsToRequest)
        }
    }

    private fun setupWebView() {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(binding.webview, true)

        binding.webview.apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.setGeolocationEnabled(true)
            settings.javaScriptCanOpenWindowsAutomatically = true
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW

            val originalUA = settings.userAgentString
            settings.userAgentString = originalUA.replace("; wv", "")

            settings.mediaPlaybackRequiresUserGesture = false
            settings.saveFormData = true
            settings.allowFileAccess = true
            settings.allowContentAccess = true

            val bridge = WebAppInterface(requireContext(), this)
            webAppInterface = bridge
            addJavascriptInterface(bridge, "Android")

            // File Download Support (PDF Invoices, Registration Forms, CSV Reports)
            setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
                try {
                    val request = DownloadManager.Request(Uri.parse(url))
                    request.setMimeType(mimeType)
                    val cookies = CookieManager.getInstance().getCookie(url)
                    if (!cookies.isNullOrBlank()) {
                        request.addRequestHeader("cookie", cookies)
                    }
                    request.addRequestHeader("User-Agent", userAgent)
                    val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                    request.setTitle(fileName)
                    request.setDescription("Mengunduh file...")
                    request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                    val dm = requireContext().getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                    dm.enqueue(request)
                    Toast.makeText(requireContext(), "Mengunduh $fileName...", Toast.LENGTH_SHORT).show()
                } catch (_: Exception) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    } catch (_: Exception) {}
                }
            }

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val url = request?.url?.toString() ?: return false

                    if (
                        url.startsWith("mailto:") ||
                        url.startsWith("tel:") ||
                        url.startsWith("whatsapp:") ||
                        url.startsWith("https://wa.me/") ||
                        url.startsWith("intent:")
                    ) {
                        return try {
                            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                            startActivity(intent)
                            true
                        } catch (_: Exception) {
                            false
                        }
                    }

                    lastAttemptedUrl = url
                    return false
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    CookieManager.getInstance().flush()
                    _binding?.webProgressBar?.visibility = View.GONE
                    if (url != null && !url.startsWith("data:") && !url.contains("/login") && !url.contains("/otp")) {
                        webAppInterface?.getFCMToken()
                    }
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?
                ) {
                    super.onReceivedError(view, request, error)
                    if (request?.isForMainFrame == true) {
                        _binding?.webProgressBar?.visibility = View.GONE
                        val retryTarget = request.url?.toString() ?: lastAttemptedUrl
                        val safeUrl = retryTarget.replace("'", "%27")
                        val offlineHtml = """
                            <!DOCTYPE html>
                            <html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
                            <style>body{font-family:sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:92vh;margin:0;padding:24px;text-align:center}.box{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 22px;max-width:360px;width:100%}h3{margin:0 0 8px;font-size:18px}p{margin:0 0 18px;font-size:14px;color:#64748b;line-height:1.5}button{background:#0b5ed7;color:#fff;border:none;border-radius:8px;padding:11px 22px;font-size:14px;font-weight:600;width:100%}</style>
                            </head><body><div class="box"><h3>Koneksi Terputus</h3><p>Tidak dapat terhubung ke server layanan. Periksa jaringan internet Anda lalu coba kembali.</p>
                            <button onclick="window.location.replace('$safeUrl')">Muat Ulang Halaman</button></div></body></html>
                        """.trimIndent()
                        view?.loadDataWithBaseURL(null, offlineHtml, "text/html", "UTF-8", retryTarget)
                    }
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView?, newProgress: Int) {
                    val bar = _binding?.webProgressBar ?: return
                    if (newProgress in 1..99) {
                        bar.visibility = View.VISIBLE
                        bar.progress = newProgress
                    } else {
                        bar.visibility = View.GONE
                    }
                }

                override fun onPermissionRequest(request: PermissionRequest?) {
                    activity?.runOnUiThread {
                        request?.grant(request.resources)
                    }
                }

                override fun onGeolocationPermissionsShowPrompt(
                    origin: String?,
                    callback: GeolocationPermissions.Callback?
                ) {
                    callback?.invoke(origin, true, false)
                }

                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    this@WebViewFragment.filePathCallback?.onReceiveValue(null)
                    this@WebViewFragment.filePathCallback = filePathCallback

                    val intent = fileChooserParams?.createIntent() ?: run {
                        this@WebViewFragment.filePathCallback = null
                        return false
                    }
                    return try {
                        fileChooserLauncher.launch(intent)
                        true
                    } catch (_: Exception) {
                        this@WebViewFragment.filePathCallback = null
                        false
                    }
                }
            }

            loadUrl(BuildConfig.BASE_URL)
        }
    }

    override fun onDestroyView() {
        super.onDestroyView()
        webAppInterface = null
        _binding = null
    }
}
