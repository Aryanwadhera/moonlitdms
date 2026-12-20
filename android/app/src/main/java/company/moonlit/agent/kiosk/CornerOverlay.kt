package company.moonlit.agent.kiosk

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.LinearLayout
import company.moonlit.agent.graph

/** A small Moonlit card drawn at the top of the screen over the kiosk app. [key] identifies the content (same key, no redraw). */
data class BannerSpec(
    val key: String,
    val title: String,
    val subtitle: String? = null,
    val accent: Int = Brand.DOT,
    val actions: List<Pair<String, () -> Unit>> = emptyList(),
)

/**
 * Overlay layer drawn over the kiosk app. Needs the "display over other apps" permission (the agent requests it for itself as
 * device owner); without it the gesture only works on the agent's own screens (see README, "unverified").
 *  - a transparent 72dp touch target in the bottom-right corner, so the 7-tap unlock gesture works while the kiosk is in front;
 *  - an optional banner at the top (offline, back online, low battery) in the one Moonlit card style.
 */
class CornerOverlay(private val ctx: Context) {
    private val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val detector = CornerTapDetector()
    private var view: View? = null
    private var edge: View? = null
    private var banner: View? = null
    private var bannerKey: String? = null

    @SuppressLint("ClickableViewAccessibility")
    fun show() {
        // From 1.6.5 only the agent's own screens can unlock the tablet, so there is no unlock target over apps any more.
        if (!CORNER_TARGET_OVER_APPS) return
        if (view != null || !Settings.canDrawOverlays(ctx)) return
        val size = (72 * ctx.resources.displayMetrics.density).toInt()
        val v = View(ctx)
        v.setOnTouchListener { _, ev ->
            if (ev.action == MotionEvent.ACTION_DOWN && detector.onTap(System.currentTimeMillis())) {
                ctx.startActivity(
                    Intent(ctx, PinActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    Kiosk.lockTaskOptions(),
                )
            }
            true
        }
        val lp = WindowManager.LayoutParams(
            size, size,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply { gravity = Gravity.BOTTOM or Gravity.END }
        try {
            wm.addView(v, lp)
            view = v
        } catch (e: Exception) {
            view = null
        }
    }

    /** Shows [spec] at the top, replacing any other banner. Null hides it. Call on the main thread. */
    fun showBanner(spec: BannerSpec?) {
        if (spec == null) {
            hideBanner()
            return
        }
        if (banner != null && bannerKey == spec.key) return
        hideBanner()
        if (!Settings.canDrawOverlays(ctx)) return
        val v = build(spec)
        // Banners with buttons take touches; the rest let every touch through to the kiosk app.
        var flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
        if (spec.actions.isEmpty()) flags = flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        val dm = ctx.resources.displayMetrics
        val width = minOf(dm.widthPixels - Brand.dp(ctx, 32), Brand.dp(ctx, 720))
        val lp = WindowManager.LayoutParams(
            width, ViewGroup.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, flags, PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = Brand.dp(ctx, 16)
        }
        try {
            wm.addView(v, lp)
            banner = v
            bannerKey = spec.key
        } catch (e: Exception) {
            banner = null
            bannerKey = null
        }
    }

    private fun build(spec: BannerSpec): View {
        val card = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            val p = Brand.dp(ctx, 18)
            setPadding(p, p, p, p)
            background = Brand.cardBackground(ctx, spec.accent)
        }
        card.addView(Brand.text(ctx, spec.title, 20f, face = Brand.SANS_MEDIUM, center = false))
        spec.subtitle?.let { card.addView(Brand.text(ctx, it, 15f, Brand.MUTED, center = false).apply { setPadding(0, Brand.dp(ctx, 4), 0, 0) }) }
        if (spec.actions.isNotEmpty()) {
            val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
            for ((label, action) in spec.actions) {
                row.addView(
                    Brand.button(ctx, label) { action() },
                    LinearLayout.LayoutParams(0, Brand.dp(ctx, 48), 1f).apply { rightMargin = Brand.dp(ctx, 8) },
                )
            }
            card.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 12) })
        }
        return card
    }

    private fun hideBanner() {
        banner?.let { runCatching { wm.removeView(it) } }
        banner = null
        bannerKey = null
    }

    fun hide() {
        hideBanner()
        hideEdge()
        view?.let { runCatching { wm.removeView(it) } }
        view = null
    }

    /**
     * The bottom-edge strip (agent >= 1.6.4, locked only): a swipe up from an app opens "Leave Store Lock". Android's own
     * Home/recents gestures are off in lock task, so this is the only thing a swipe up does. Ignored on agent screens.
     */
    @SuppressLint("ClickableViewAccessibility")
    fun showEdge() {
        if (edge != null || !Settings.canDrawOverlays(ctx)) return
        val density = ctx.resources.displayMetrics.density
        val distance = EdgeSwipe.DISTANCE_DP * density
        var downX = 0f
        var downY = 0f
        var fired = false
        val v = View(ctx)
        v.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downX = ev.rawX; downY = ev.rawY; fired = false }
                MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP -> {
                    if (!fired && EdgeSwipe.isSwipeUp(ev.rawX - downX, ev.rawY - downY, distance)) {
                        fired = true
                        val g = ctx.graph
                        if (EdgeSwipe.shouldOpen(!SupportSession.isActive(ctx), KioskState.agentScreenVisible, g.store.lostMode, Launcher.pinned(ctx) != null)) openAppSheet(ctx)
                    }
                }
            }
            true
        }
        val lp = WindowManager.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, (EdgeSwipe.STRIP_DP * density).toInt(),
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply { gravity = Gravity.BOTTOM or Gravity.START }
        try {
            wm.addView(v, lp)
            edge = v
        } catch (e: Exception) {
            edge = null
        }
    }

    fun hideEdge() {
        edge?.let { runCatching { wm.removeView(it) } }
        edge = null
    }

    companion object {
        const val CORNER_TARGET_OVER_APPS = false

        /** The app sheet (Go to Home Screen / Lock this app). Never the tablet's unlock. */
        fun openAppSheet(ctx: Context) {
            if (KioskState.exitPromptOpen) return
            KioskState.exitPromptOpen = true
            runCatching {
                ctx.startActivity(Intent(ctx, AppSheetActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), Kiosk.lockTaskOptions())
            }.onFailure { KioskState.exitPromptOpen = false }
        }
    }

    /** The "Wi-Fi" button: opens the agent's own Wi-Fi panel in lock task. */
    fun openWifiPanel() {
        runCatching {
            ctx.startActivity(
                Intent(ctx, company.moonlit.agent.wifi.WifiPanelActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                Kiosk.lockTaskOptions(),
            )
        }
    }

    /** The "Try again" button: re-validate the connection and ask the service to sync right away. */
    fun tryAgain() {
        ctx.graph.network.recheck()
        company.moonlit.agent.sync.AgentService.requestSync(ctx)
    }
}
