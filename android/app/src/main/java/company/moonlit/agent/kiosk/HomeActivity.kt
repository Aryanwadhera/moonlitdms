package company.moonlit.agent.kiosk

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.graph
import company.moonlit.agent.setup.EnrollActivity

/**
 * The persistent HOME activity. It starts the kiosk package in lock task and, because it is HOME, is what
 * the system returns to when the kiosk exits, at which point it relaunches the kiosk. When the kiosk app is
 * not installed it shows the policy's fallbackUrl full screen in lock task.
 */
class HomeActivity : AppCompatActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var status: TextView
    private lateinit var enrollButton: Button
    private var web: WebView? = null
    private var webHost: String? = null
    private lateinit var root: FrameLayout
    private val taps = CornerTapDetector()
    private val launchTimes = ArrayDeque<Long>()
    private val routeRunnable = Runnable { route() }

    @SuppressLint("ClickableViewAccessibility")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {} // HOME never finishes
        })
        root = FrameLayout(this).apply { setBackgroundColor(Color.parseColor("#0B1020")) }
        status = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 22f
            gravity = Gravity.CENTER
        }
        enrollButton = Button(this).apply {
            text = "Enroll this device"
            visibility = View.GONE
            setOnClickListener { startActivity(Intent(context, EnrollActivity::class.java)) }
        }
        root.addView(status, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
        root.addView(enrollButton, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER_HORIZONTAL or Gravity.BOTTOM).apply { bottomMargin = 160 })
        // Hidden hot zone, bottom-right. Seven quick taps open the support PIN prompt.
        val zone = View(this)
        zone.setOnTouchListener { _, ev ->
            if (ev.action == MotionEvent.ACTION_DOWN && taps.onTap(System.currentTimeMillis())) openPin()
            true
        }
        val size = (96 * resources.displayMetrics.density).toInt()
        root.addView(zone, FrameLayout.LayoutParams(size, size, Gravity.BOTTOM or Gravity.END))
        setContentView(root)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
        route()
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        handler.removeCallbacksAndMessages(null)
        super.onPause()
    }

    private fun openPin() {
        // No support PIN from the server means the support exit is disabled: the gesture does nothing.
        if (graph.supportPin() == null) return
        startActivity(Intent(this, PinActivity::class.java), Kiosk.lockTaskOptions())
    }

    private fun showStatus(text: String, enroll: Boolean = false) {
        hideWeb()
        status.text = text
        enrollButton.visibility = if (enroll) View.VISIBLE else View.GONE
    }

    private fun route() {
        handler.removeCallbacksAndMessages(null)
        val g = graph
        val store = g.store
        when {
            store.lostMode -> startActivity(Intent(this, LostActivity::class.java), Kiosk.lockTaskOptions())
            !store.isEnrolled -> showStatus("Moonlit Agent\nNot enrolled yet", enroll = g.dpm.isOwner || BuildConfig.DEBUG)
            else -> {
                val policy = g.policy()
                val fallback = policy?.kiosk?.fallbackUrl
                if (policy?.kiosk?.pkg != null && packageManager.getLaunchIntentForPackage(policy.kiosk.pkg!!) != null) {
                    launchKioskThrottled(policy)
                } else if (fallback != null && WebGuard.allowedHost(fallback) != null) {
                    showWeb(fallback)
                    // Poll for the kiosk app to appear (it may be installing).
                    handler.postDelayed(routeRunnable, 30_000)
                } else {
                    showStatus("Moonlit Agent\nWaiting for policy")
                    handler.postDelayed(routeRunnable, 10_000)
                }
            }
        }
    }

    private fun launchKioskThrottled(policy: company.moonlit.agent.policy.Policy) {
        val now = System.currentTimeMillis()
        while (launchTimes.isNotEmpty() && now - launchTimes.first() > 30_000) launchTimes.removeFirst()
        // A crash-looping kiosk must not spin the CPU: after 5 launches in 30s, wait 5s between tries.
        val delay = if (launchTimes.size >= 5) 5_000L else 250L
        showStatus("Starting kiosk...")
        handler.postDelayed({
            launchTimes.addLast(System.currentTimeMillis())
            if (!Kiosk.launch(this, policy)) route()
        }, delay)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showWeb(url: String) {
        webHost = WebGuard.allowedHost(url)
        status.text = ""
        enrollButton.visibility = View.GONE
        val w = web ?: WebView(this).also {
            it.settings.javaScriptEnabled = true
            it.settings.domStorageEnabled = true
            // Locked down: no file/content access, no mixed content, no JS bridge, no remote debugging in release.
            it.settings.allowFileAccess = false
            it.settings.allowContentAccess = false
            @Suppress("DEPRECATION")
            it.settings.allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            it.settings.allowUniversalAccessFromFileURLs = false
            it.settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
            it.webViewClient = object : WebViewClient() {
                // Keep top-level navigation (including redirects) on the fallback URL's host; block everything else.
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                    !WebGuard.isAllowed(webHost, request.url.toString())
            }
            root.addView(it, 0, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            web = it
        }
        if (w.url != url) w.loadUrl(url)
        w.visibility = View.VISIBLE
        if (graph.dpm.dpm.isLockTaskPermitted(packageName)) runCatching { startLockTask() }
    }

    private fun hideWeb() {
        web?.visibility = View.GONE
    }

    override fun onDestroy() {
        web?.destroy()
        super.onDestroy()
    }
}
