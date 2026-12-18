package company.moonlit.agent.kiosk

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import company.moonlit.agent.graph
import company.moonlit.agent.policy.AppLockdownRunner

/** Shared look for the screens the agent draws itself: #111111, the Moonlit dot, the system sans. */
internal object Brand {
    val BG: Int = Color.parseColor("#111111")
    val DOT: Int = Color.parseColor("#1AA2F8")
    val MUTED: Int = Color.parseColor("#9AA0A6")
    val SANS: Typeface = Typeface.create("sans-serif", Typeface.NORMAL)
    val SANS_LIGHT: Typeface = Typeface.create("sans-serif-light", Typeface.NORMAL)
    val SANS_MEDIUM: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)

    val WARN: Int = Color.parseColor("#E5484D")

    /** The one Moonlit look for every agent notice, banner and toast: a #111111 card with a thin accent outline. */
    fun cardBackground(ctx: Context, accent: Int = DOT, alpha: Int = 245): GradientDrawable = GradientDrawable().apply {
        cornerRadius = dp(ctx, 18).toFloat()
        setColor(Color.argb(alpha, 17, 17, 17))
        setStroke(dp(ctx, 2), accent)
    }

    fun dp(ctx: Context, v: Int): Int = (v * ctx.resources.displayMetrics.density).toInt()

    fun dot(ctx: Context, sizeDp: Int): View = View(ctx).apply {
        background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(DOT) }
        layoutParams = LinearLayout.LayoutParams(dp(ctx, sizeDp), dp(ctx, sizeDp)).apply { bottomMargin = dp(ctx, 20) }
    }

    fun text(ctx: Context, s: String, sp: Float, color: Int = Color.WHITE, face: Typeface = SANS, center: Boolean = true): TextView =
        TextView(ctx).apply {
            text = s
            textSize = sp
            setTextColor(color)
            typeface = face
            if (center) gravity = Gravity.CENTER
        }

    fun button(ctx: Context, label: String, primary: Boolean = false, onClick: () -> Unit): Button = Button(ctx).apply {
        text = label
        isAllCaps = false
        typeface = SANS_MEDIUM
        setTextColor(if (primary) Color.parseColor("#06121F") else Color.WHITE)
        textSize = if (primary) 24f else 17f
        background = GradientDrawable().apply {
            cornerRadius = dp(ctx, 14).toFloat()
            setColor(if (primary) DOT else Color.parseColor("#2A2A2A"))
        }
        setOnClickListener { onClick() }
    }

    /** Label and value rows in two columns of text. */
    fun infoBlock(ctx: Context, rows: List<Pair<String, String>>, sp: Float): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        for ((k, v) in rows) {
            val r = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(ctx, 4), 0, dp(ctx, 4)) }
            r.addView(text(ctx, k, sp, MUTED, center = false), LinearLayout.LayoutParams(dp(ctx, 150), ViewGroup.LayoutParams.WRAP_CONTENT))
            r.addView(text(ctx, v, sp, Color.WHITE, center = false), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            addView(r)
        }
    }

    fun page(ctx: Context): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        setBackgroundColor(BG)
        val p = dp(ctx, 32)
        setPadding(p, p, p, p)
    }

    fun scroll(ctx: Context, content: View): ScrollView = ScrollView(ctx).apply {
        setBackgroundColor(BG)
        isFillViewport = true
        addView(content, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }
}

/**
 * "Setting up your Moonlit Device" with live install status, a retry button after a failure, the same support entry
 * points as the Device panel (Unlock, Device info), a connectivity check and Contact Moonlit and a compact device block.
 */
internal class SetupView(
    private val ctx: Context,
    private val onRetry: () -> Unit,
    private val onUnlock: () -> Unit,
    private val onDeviceInfo: () -> Unit,
    private val onCheckNow: () -> Unit,
    private val onWifi: () -> Unit,
    private val onHelp: () -> Unit,
) {
    private val title = Brand.text(ctx, KioskSetup.TITLE, 30f, face = Brand.SANS_LIGHT)
    private val message = Brand.text(ctx, "", 16f, Brand.MUTED)
    private val status = Brand.text(ctx, "", 19f, Brand.MUTED)
    private val retry = Brand.button(ctx, "Retry now") { onRetry() }.apply { visibility = View.GONE }
    private val info = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private var infoAt = 0L
    val view: View

    init {
        val col = Brand.page(ctx)
        col.gravity = Gravity.CENTER
        col.addView(Brand.dot(ctx, 56))
        col.addView(title)
        col.addView(status, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 12) })
        col.addView(retry, LinearLayout.LayoutParams(Brand.dp(ctx, 220), Brand.dp(ctx, 52)).apply { topMargin = Brand.dp(ctx, 20) })
        val checkRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        checkRow.addView(Brand.button(ctx, "Check now") { onCheckNow() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { rightMargin = Brand.dp(ctx, 8) })
        checkRow.addView(Brand.button(ctx, "Wi-Fi") { onWifi() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { leftMargin = Brand.dp(ctx, 8) })
        col.addView(checkRow, LinearLayout.LayoutParams(Brand.dp(ctx, 420), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 20) })
        val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        row.addView(Brand.button(ctx, "Unlock") { onUnlock() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { rightMargin = Brand.dp(ctx, 8) })
        row.addView(Brand.button(ctx, "Device info") { onDeviceInfo() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { leftMargin = Brand.dp(ctx, 8) })
        col.addView(row, LinearLayout.LayoutParams(Brand.dp(ctx, 420), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 12) })
        col.addView(Brand.button(ctx, "Contact Moonlit") { onHelp() }, LinearLayout.LayoutParams(Brand.dp(ctx, 420), Brand.dp(ctx, 56)).apply { topMargin = Brand.dp(ctx, 12) })
        col.addView(message, LinearLayout.LayoutParams(Brand.dp(ctx, 420), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 12) })
        col.addView(info, LinearLayout.LayoutParams(Brand.dp(ctx, 520), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 36) })
        view = Brand.scroll(ctx, col)
    }

    fun say(s: String) {
        message.text = s
    }

    fun render(nowMs: Long) {
        val s = KioskSetup.status
        val net = ctx.graph.network.snapshot()
        // The connectivity line is always shown while not online, so a stuck install is never a mystery.
        status.text = KioskSetup.describe(s, nowMs) + if (net.state == company.moonlit.agent.net.ConnState.ONLINE) "" else "\n" + company.moonlit.agent.net.Connectivity.describe(net.state, net.ssid)
        retry.visibility = if (s is SetupStatus.Failed) View.VISIBLE else View.GONE
        if (nowMs - infoAt > 5_000) {
            infoAt = nowMs
            info.removeAllViews()
            info.addView(Brand.infoBlock(ctx, DeviceInfo.rows(ctx, compact = true), 14f))
        }
    }
}

/** The no-PIN, read-only Device panel. */
internal class PanelView(
    private val ctx: Context,
    private val onBack: () -> Unit,
    private val onSync: () -> Unit,
    private val onStaffExit: () -> Unit,
    private val onHelp: () -> Unit,
) {
    private val info = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private val message = Brand.text(ctx, "", 16f, Brand.MUTED)
    private val back = Brand.button(ctx, "Back to Passport OS", primary = true) { onBack() }
    val view: View

    init {
        val col = Brand.page(ctx)
        val header = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        header.addView(Brand.dot(ctx, 28).apply { (layoutParams as LinearLayout.LayoutParams).apply { bottomMargin = 0; rightMargin = Brand.dp(ctx, 14) } })
        header.addView(Brand.text(ctx, "This tablet", 26f, face = Brand.SANS_LIGHT, center = false))
        col.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        col.addView(info, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 20) })
        col.addView(back, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(ctx, 88)).apply { topMargin = Brand.dp(ctx, 28) })
        val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        row.addView(Brand.button(ctx, "Sync now") { onSync() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { rightMargin = Brand.dp(ctx, 8) })
        row.addView(Brand.button(ctx, "Unlock") { onStaffExit() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { leftMargin = Brand.dp(ctx, 8) })
        col.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 16) })
        col.addView(Brand.button(ctx, "Contact Moonlit") { onHelp() }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(ctx, 56)).apply { topMargin = Brand.dp(ctx, 12) })
        col.addView(message, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 16) })
        view = Brand.scroll(ctx, col)
    }

    /** "Back to Passport OS" once the kiosk app is installed, a plain "Back" on the Setup screen's Device info. */
    fun setBackLabel(label: String) {
        back.text = label
    }

    fun refresh() {
        info.removeAllViews()
        info.addView(Brand.infoBlock(ctx, DeviceInfo.rows(ctx), 17f))
    }

    fun say(s: String) {
        message.text = s
    }
}

/**
 * The unlocked screen, shown by the agent's own HOME while the kiosk is unlocked: who unlocked it and when it relocks,
 * Lock now / Extend, quick Settings and Wi-Fi buttons, and a grid of every launchable app (the normal Android OS).
 * The agent stays the preferred HOME, so a Home press from any app lands here and is always usable.
 */
internal class SupportView(
    private val ctx: Context,
    private val revoked: () -> Boolean,
    private val onSettings: () -> Unit,
    private val onWifi: () -> Unit,
    private val onSync: () -> Unit,
    private val onReenroll: () -> Unit,
    private val onReturn: () -> Unit,
    private val onLockNow: () -> Unit,
    private val onExtend: () -> Unit,
    private val onDeviceDetails: () -> Unit,
    private val onHelp: () -> Unit,
) {
    private val banner = Brand.text(ctx, "", 24f, face = Brand.SANS_LIGHT)
    private val clock = Brand.text(ctx, "", 40f, face = Brand.SANS_LIGHT)
    private val note = Brand.text(ctx, "", 16f, Brand.MUTED)
    private val buttons = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private val grid = android.widget.GridLayout(ctx).apply { columnCount = COLUMNS }
    private var shownButtons: String? = null
    private var appsLoadedAt = 0L
    private var loading = false
    private val ui = android.os.Handler(android.os.Looper.getMainLooper())
    val view: View

    init {
        val col = Brand.page(ctx)
        col.gravity = Gravity.CENTER_HORIZONTAL
        col.addView(Brand.dot(ctx, 36))
        col.addView(banner)
        col.addView(clock)
        col.addView(note, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = Brand.dp(ctx, 12) })
        col.addView(buttons, LinearLayout.LayoutParams(Brand.dp(ctx, 420), ViewGroup.LayoutParams.WRAP_CONTENT))
        col.addView(Brand.text(ctx, "Apps", 18f, Brand.MUTED).apply { setPadding(0, Brand.dp(ctx, 20), 0, Brand.dp(ctx, 8)) })
        col.addView(grid, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        view = Brand.scroll(ctx, col)
    }

    private fun addButton(label: String, primary: Boolean = false, action: () -> Unit) {
        buttons.addView(Brand.button(ctx, label, primary, action), LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(ctx, if (primary) 64 else 52)).apply { topMargin = Brand.dp(ctx, 10) })
    }

    fun render(remainingMs: Long, bannerText: String, nowMs: Long) {
        banner.text = bannerText
        clock.visibility = View.VISIBLE
        clock.text = SupportTiming.clock(remainingMs)
        val r = revoked()
        note.text = if (r) "Needs re-enrollment: the server no longer recognizes this agent. Store Lock keeps running with the last policy." else "Restrictions stay on. The tablet locks again when the timer ends."
        val key = "unlocked:$r"
        if (shownButtons != key) {
            shownButtons = key
            buttons.removeAllViews()
            addButton("Device details", primary = true) { onDeviceDetails() }
            addButton("Lock now", primary = true) { onLockNow() }
            addButton("Extend") { onExtend() }
            addButton("Settings") { onSettings() }
            addButton("Wi-Fi settings") { onWifi() }
            addButton("Sync now") { onSync() }
            addButton("Contact Moonlit") { onHelp() }
            if (r) addButton("Re-enroll this device") { onReenroll() }
            addButton("Back to Passport OS") { onReturn() }
        }
        if (!loading && nowMs - appsLoadedAt > APPS_REFRESH_MS) loadApps(nowMs)
    }

    /** Full unlock (demo unit): no timer, the unlocked app grid, Lock. */
    fun renderFull(nowMs: Long) {
        banner.text = "Full unlock"
        clock.visibility = View.GONE
        val r = revoked()
        note.text = if (r) "Needs re-enrollment: the server no longer recognizes this agent." else ""
        val key = "full:$r"
        if (shownButtons != key) {
            shownButtons = key
            buttons.removeAllViews()
            addButton("Lock", primary = true) { onLockNow() }
            addButton("Device details") { onDeviceDetails() }
            addButton("Settings") { onSettings() }
            addButton("Wi-Fi settings") { onWifi() }
            addButton("Sync now") { onSync() }
            addButton("Contact Moonlit") { onHelp() }
            if (r) addButton("Re-enroll this device") { onReenroll() }
        }
        // Apps the agent suspended are released a moment after the session opens, so the grid refreshes quickly.
        if (!loading && nowMs - appsLoadedAt > FULL_APPS_REFRESH_MS) loadApps(nowMs)
    }

    /** The demo profile (no kiosk in the policy): the same grid as the permanent Home, with no timer and no lock buttons. */
    fun renderOpen(nowMs: Long) {
        banner.text = "Moonlit Device"
        clock.visibility = View.GONE
        val r = revoked()
        note.text = if (r) "Needs re-enrollment: the server no longer recognizes this agent." else ""
        val key = "open:$r"
        if (shownButtons != key) {
            shownButtons = key
            buttons.removeAllViews()
            addButton("Device details", primary = true) { onDeviceDetails() }
            addButton("Settings") { onSettings() }
            addButton("Wi-Fi settings") { onWifi() }
            addButton("Sync now") { onSync() }
            addButton("Contact Moonlit") { onHelp() }
            if (r) addButton("Re-enroll this device") { onReenroll() }
        }
        if (!loading && nowMs - appsLoadedAt > APPS_REFRESH_MS) loadApps(nowMs)
    }

    /** Resolves the launchable apps off the UI thread, then fills the grid. */
    private fun loadApps(nowMs: Long) {
        loading = true
        appsLoadedAt = nowMs
        Thread {
            val pm = ctx.packageManager
            val q = android.content.Intent(android.content.Intent.ACTION_MAIN).addCategory(android.content.Intent.CATEGORY_LAUNCHER)
            val infos = runCatching { pm.queryIntentActivities(q, 0) }.getOrDefault(emptyList())
            val entries = infos.map { AppEntry(it.activityInfo.packageName, it.loadLabel(pm).toString()) }
            val g = ctx.graph
            val policy = g.policy()
            // Allowed, non-suspended apps only. With an allowlist in force, only the keep set shows at all.
            val allowedOnly = if (policy?.apps?.isAllowlist == true && !g.store.fullSession) AppLockdownRunner.keepSet(ctx, g.store, policy) else null
            val picked = AppGrid.select(
                entries, ctx.packageName,
                isSuspended = { pkg -> runCatching { g.dpm.isOwner && g.dpm.dpm.isPackageSuspended(g.dpm.admin, pkg) }.getOrDefault(false) },
                allowedOnly = allowedOnly,
            )
            val icons = picked.associate { e -> e.pkg to runCatching { pm.getApplicationIcon(e.pkg) }.getOrNull() }
            ui.post {
                loading = false
                grid.removeAllViews()
                for (e in picked) grid.addView(cell(e, icons[e.pkg]))
            }
        }.start()
    }

    private fun cell(e: AppEntry, icon: android.graphics.drawable.Drawable?): View {
        val c = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(Brand.dp(ctx, 6), Brand.dp(ctx, 8), Brand.dp(ctx, 6), Brand.dp(ctx, 8))
            setOnClickListener {
                val i = ctx.packageManager.getLaunchIntentForPackage(e.pkg)
                if (i != null) {
                    ctx.graph.store.let { it.recentApps = RecentApps.push(it.recentApps, e.pkg, ctx.packageName) }
                    runCatching { ctx.startActivity(i.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)) }
                }
            }
        }
        c.addView(android.widget.ImageView(ctx).apply { setImageDrawable(icon) }, LinearLayout.LayoutParams(Brand.dp(ctx, 56), Brand.dp(ctx, 56)))
        c.addView(Brand.text(ctx, e.label, 13f).apply { maxLines = 2; ellipsize = android.text.TextUtils.TruncateAt.END })
        c.layoutParams = android.widget.GridLayout.LayoutParams(android.widget.GridLayout.spec(android.widget.GridLayout.UNDEFINED, 1f), android.widget.GridLayout.spec(android.widget.GridLayout.UNDEFINED, 1f)).apply {
            width = 0
        }
        return c
    }

    private companion object {
        const val COLUMNS = 5
        const val APPS_REFRESH_MS = 30_000L
        const val FULL_APPS_REFRESH_MS = 5_000L
    }
}
