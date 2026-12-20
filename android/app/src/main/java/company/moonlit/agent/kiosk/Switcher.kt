package company.moonlit.agent.kiosk

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.TextUtils
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import company.moonlit.agent.graph

/** How a touch on the edge handle is read: a tap or a swipe towards the screen opens the panel, a vertical drag moves the handle. */
object HandleGesture {
    enum class Kind { NONE, TAP, DRAG, OPEN }

    /** [dx], [dy] are the movement since the finger went down; [slop] is the touch slop and [openDistance] the swipe distance, both in px. */
    fun classify(dx: Float, dy: Float, slop: Float, openDistance: Float, released: Boolean): Kind = when {
        // The handle sits on the right edge, so "towards the screen" is a leftward swipe.
        -dx >= openDistance && Math.abs(dx) > Math.abs(dy) -> Kind.OPEN
        Math.abs(dy) > slop && Math.abs(dy) >= Math.abs(dx) -> Kind.DRAG
        released && Math.abs(dx) <= slop && Math.abs(dy) <= slop -> Kind.TAP
        else -> Kind.NONE
    }

    /** Keeps the handle fully on screen. */
    fun clampY(y: Int, handleHeight: Int, screenHeight: Int): Int = y.coerceIn(0, maxOf(0, screenHeight - handleHeight))
}

/**
 * Owns the Moonlit switcher: shown only during a full unlock, gone otherwise. [sync] is cheap and safe from any thread;
 * the service calls it every few seconds, and a session start or end calls it at once.
 */
object SwitcherController {
    private val ui = Handler(Looper.getMainLooper())
    private var overlay: SwitcherOverlay? = null

    fun sync(ctx: Context) {
        val app = ctx.applicationContext
        onMain {
            val store = app.graph.store
            if (store.fullSession && !store.lostMode) {
                val o = overlay ?: SwitcherOverlay(app).also { overlay = it }
                o.show()
            } else {
                hideNow()
            }
        }
    }

    fun hide() = onMain { hideNow() }

    private fun hideNow() {
        overlay?.hide()
        overlay = null
    }

    private fun onMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block() else ui.post { block() }
    }
}

/**
 * The Moonlit switcher (full unlock only): a small handle on the right edge, draggable vertically, drawn over every app with
 * TYPE_APPLICATION_OVERLAY (the same approach as [CornerOverlay]). A tap or a swipe opens a panel with "Recent" (the last 8 apps
 * launched through the agent's grid or this panel), "All apps" (launchable, non-suspended) and the buttons Home and Lock.
 * Needs the "display over other apps" permission, which the agent grants itself as device owner.
 */
class SwitcherOverlay(private val ctx: Context) {
    private val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val ui = Handler(Looper.getMainLooper())
    private var handle: View? = null
    private var handleLp: WindowManager.LayoutParams? = null
    private var panel: View? = null

    private val density get() = ctx.resources.displayMetrics.density
    private fun dp(v: Int) = (v * density).toInt()

    fun show() {
        if (handle != null || !Settings.canDrawOverlays(ctx)) return
        val dm = ctx.resources.displayMetrics
        val h = dp(HANDLE_HEIGHT_DP)
        val v = buildHandle()
        val lp = WindowManager.LayoutParams(
            dp(HANDLE_WIDTH_DP), h,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.END
            y = HandleGesture.clampY(dm.heightPixels * 2 / 5, h, dm.heightPixels)
        }
        try {
            wm.addView(v, lp)
            handle = v
            handleLp = lp
        } catch (e: Exception) {
            handle = null
            handleLp = null
        }
    }

    fun hide() {
        closePanel()
        handle?.let { runCatching { wm.removeView(it) } }
        handle = null
        handleLp = null
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun buildHandle(): View {
        val v = View(ctx)
        v.background = GradientDrawable().apply {
            val r = dp(12).toFloat()
            cornerRadii = floatArrayOf(r, r, 0f, 0f, 0f, 0f, r, r) // rounded on the screen side only
            setColor(Color.parseColor("#E61AA2F8"))
        }
        val slop = android.view.ViewConfiguration.get(ctx).scaledTouchSlop.toFloat()
        val open = dp(OPEN_SWIPE_DP).toFloat()
        var downX = 0f
        var downY = 0f
        var startY = 0
        var dragging = false
        var opened = false
        v.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = ev.rawX
                    downY = ev.rawY
                    startY = handleLp?.y ?: 0
                    dragging = false
                    opened = false
                }
                MotionEvent.ACTION_MOVE -> {
                    if (!opened) when (HandleGesture.classify(ev.rawX - downX, ev.rawY - downY, slop, open, released = false)) {
                        HandleGesture.Kind.OPEN -> { opened = true; openPanel() }
                        HandleGesture.Kind.DRAG -> { dragging = true; moveTo(startY + (ev.rawY - downY).toInt()) }
                        else -> Unit
                    }
                }
                MotionEvent.ACTION_UP -> {
                    if (!opened && !dragging && HandleGesture.classify(ev.rawX - downX, ev.rawY - downY, slop, open, released = true) == HandleGesture.Kind.TAP) openPanel()
                }
            }
            true
        }
        return v
    }

    private fun moveTo(y: Int) {
        val lp = handleLp ?: return
        val view = handle ?: return
        lp.y = HandleGesture.clampY(y, lp.height, ctx.resources.displayMetrics.heightPixels)
        runCatching { wm.updateViewLayout(view, lp) }
    }

    // ---- panel ----

    private fun openPanel() {
        if (panel != null) return
        if (!Settings.canDrawOverlays(ctx)) return
        val dm = ctx.resources.displayMetrics
        val root = FrameLayout(ctx)
        val scrim = View(ctx).apply {
            setBackgroundColor(Color.parseColor("#99000000"))
            setOnClickListener { closePanel() }
        }
        root.addView(scrim, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        val card = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            val p = dp(16)
            setPadding(p, p, p, p)
            background = Brand.cardBackground(ctx, Brand.DOT, alpha = 255)
            isClickable = true // swallow touches so they do not reach the scrim
        }
        val recentTitle = Brand.text(ctx, "Recent", 16f, Brand.MUTED, center = false)
        val recentGrid = GridLayout(ctx).apply { columnCount = COLUMNS }
        val allTitle = Brand.text(ctx, "All apps", 16f, Brand.MUTED, center = false)
        val allGrid = GridLayout(ctx).apply { columnCount = COLUMNS }
        val content = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        content.addView(recentTitle)
        content.addView(recentGrid, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(12) })
        content.addView(allTitle)
        content.addView(allGrid, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val scroll = ScrollView(ctx).apply { addView(content, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)) }
        card.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        row.addView(Brand.button(ctx, "Home") { goHome() }, LinearLayout.LayoutParams(0, dp(52), 1f).apply { rightMargin = dp(6) })
        row.addView(Brand.button(ctx, "Lock", primary = false) { lock() }, LinearLayout.LayoutParams(0, dp(52), 1f).apply { leftMargin = dp(6) })
        card.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(12) })

        val width = minOf(dp(PANEL_WIDTH_DP), dm.widthPixels * 85 / 100)
        root.addView(card, FrameLayout.LayoutParams(width, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.END).apply {
            val m = dp(12)
            setMargins(m, m, m, m)
        })

        val lp = WindowManager.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        )
        try {
            wm.addView(root, lp)
            panel = root
        } catch (e: Exception) {
            panel = null
            return
        }
        loadApps(root, recentTitle, recentGrid, allGrid)
    }

    fun closePanel() {
        panel?.let { runCatching { wm.removeView(it) } }
        panel = null
    }

    /** The real home screen during a full unlock (the stock launcher is the preferred HOME then). */
    private fun goHome() {
        closePanel()
        Launcher.goHome(ctx)
    }

    private fun lock() {
        closePanel()
        SupportSession.end(ctx)
    }

    private fun launch(pkg: String) {
        val i = ctx.packageManager.getLaunchIntentForPackage(pkg) ?: return
        ctx.graph.store.let { it.recentApps = RecentApps.push(it.recentApps, pkg, ctx.packageName) }
        closePanel()
        runCatching { ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    /** Resolves the launchable, non-suspended apps off the UI thread, then fills both grids. */
    private fun loadApps(root: View, recentTitle: View, recentGrid: GridLayout, allGrid: GridLayout) {
        Thread {
            val pm = ctx.packageManager
            val g = ctx.graph
            val q = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            val infos = runCatching { pm.queryIntentActivities(q, 0) }.getOrDefault(emptyList())
            val entries = infos.map { AppEntry(it.activityInfo.packageName, it.loadLabel(pm).toString()) }
            val all = AppGrid.select(
                entries, ctx.packageName,
                isSuspended = { pkg -> runCatching { g.dpm.isOwner && g.dpm.dpm.isPackageSuspended(g.dpm.admin, pkg) }.getOrDefault(false) },
            )
            val byPkg = all.associateBy { it.pkg }
            val recent = RecentApps.visible(g.store.recentApps, byPkg.keys).mapNotNull { byPkg[it] }
            val icons = all.associate { e -> e.pkg to runCatching { pm.getApplicationIcon(e.pkg) }.getOrNull() }
            ui.post {
                if (panel !== root) return@post
                recentTitle.visibility = if (recent.isEmpty()) View.GONE else View.VISIBLE
                recentGrid.removeAllViews()
                for (e in recent) recentGrid.addView(cell(e, icons[e.pkg]))
                allGrid.removeAllViews()
                for (e in all) allGrid.addView(cell(e, icons[e.pkg]))
            }
        }.start()
    }

    private fun cell(e: AppEntry, icon: Drawable?): View {
        val c = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(4), dp(8), dp(4), dp(8))
            setOnClickListener { launch(e.pkg) }
        }
        c.addView(ImageView(ctx).apply { setImageDrawable(icon) }, LinearLayout.LayoutParams(dp(48), dp(48)))
        c.addView(Brand.text(ctx, e.label, 12f).apply { maxLines = 2; ellipsize = TextUtils.TruncateAt.END })
        c.layoutParams = GridLayout.LayoutParams(GridLayout.spec(GridLayout.UNDEFINED, 1f), GridLayout.spec(GridLayout.UNDEFINED, 1f)).apply { width = 0 }
        return c
    }

    private companion object {
        const val HANDLE_WIDTH_DP = 22
        const val HANDLE_HEIGHT_DP = 96
        const val OPEN_SWIPE_DP = 40
        const val PANEL_WIDTH_DP = 420
        const val COLUMNS = 4
    }
}
