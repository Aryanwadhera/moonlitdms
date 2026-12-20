package company.moonlit.agent.kiosk

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.graph
import company.moonlit.agent.net.ConnState
import java.text.DateFormat
import java.util.Date

internal object LauncherColors {
    val CARD: Int = Color.parseColor("#1A1A1A")
    val CARD_EDGE: Int = Color.parseColor("#262626")
    val GOOD: Int = Color.parseColor("#30A46C")
    val WARN: Int = Color.parseColor("#F2B84B")
    val BAD: Int = Color.parseColor("#E5484D")

    fun health(h: Health): Int = when (h) {
        Health.GOOD -> GOOD
        Health.WARN -> WARN
        Health.BAD -> BAD
    }

    fun card(ctx: Context, radiusDp: Int = 20): GradientDrawable = GradientDrawable().apply {
        cornerRadius = Brand.dp(ctx, radiusDp).toFloat()
        setColor(CARD)
        setStroke(Brand.dp(ctx, 1), CARD_EDGE)
    }
}

/** Four rising bars; [level] 0..4 are lit. Grey bars and a red slash when [offline]. */
internal class WifiBarsView(ctx: Context) : View(ctx) {
    var level: Int = 0
        set(v) { field = v.coerceIn(0, 4); invalidate() }
    var offline: Boolean = false
        set(v) { field = v; invalidate() }
    private val on = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE }
    private val off = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#3A3A3A") }
    private val slash = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = LauncherColors.BAD; strokeCap = Paint.Cap.ROUND }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val gap = w * 0.08f
        val bw = (w - gap * 3) / 4
        val r = bw * 0.3f
        for (i in 0 until 4) {
            val top = h - h * (i + 1) / 4f
            val left = i * (bw + gap)
            canvas.drawRoundRect(RectF(left, top, left + bw, h), r, r, if (!offline && i < level) on else off)
        }
        if (offline) {
            slash.strokeWidth = w * 0.09f
            canvas.drawLine(w * 0.05f, h * 0.1f, w * 0.95f, h * 0.95f, slash)
        }
    }
}

/**
 * A drawn landscape tablet, the "device cut-out" on the device page: a dark bezel with a soft blue glow, a camera dot,
 * and on its screen the app it is showing (icon and name) over a Moonlit gradient.
 */
internal class DeviceFrameView(ctx: Context) : View(ctx) {
    var icon: Drawable? = null
        set(v) { field = v; invalidate() }
    var caption: String = ""
        set(v) { field = v; invalidate() }
    var badge: String = ""
        set(v) { field = v; invalidate() }

    private val density = ctx.resources.displayMetrics.density
    private val glow = Paint(Paint.ANTI_ALIAS_FLAG)
    private val bezel = Paint(Paint.ANTI_ALIAS_FLAG)
    private val edge = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val screen = Paint(Paint.ANTI_ALIAS_FLAG)
    private val camera = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#2C2C2C") }
    private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE; textAlign = Paint.Align.CENTER; typeface = Brand.SANS_MEDIUM }
    private val badgeText = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#06121F"); textAlign = Paint.Align.CENTER; typeface = Brand.SANS_MEDIUM }
    private val badgeBg = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Brand.DOT }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val pad = 14 * density
        val body = RectF(pad, pad, w - pad, h - pad)
        val radius = body.height() * 0.09f

        // Glow behind the tablet.
        glow.shader = RadialGradient(w / 2, h / 2, w * 0.6f, Color.argb(90, 26, 162, 248), Color.TRANSPARENT, Shader.TileMode.CLAMP)
        canvas.drawRect(0f, 0f, w, h, glow)

        bezel.shader = LinearGradient(0f, body.top, 0f, body.bottom, Color.parseColor("#2A2A2A"), Color.parseColor("#141414"), Shader.TileMode.CLAMP)
        canvas.drawRoundRect(body, radius, radius, bezel)
        edge.strokeWidth = 1.5f * density
        edge.shader = LinearGradient(body.left, body.top, body.right, body.bottom, Color.parseColor("#5A5A5A"), Color.parseColor("#1F1F1F"), Shader.TileMode.CLAMP)
        canvas.drawRoundRect(body, radius, radius, edge)

        val inset = body.height() * 0.075f
        val scr = RectF(body.left + inset, body.top + inset, body.right - inset, body.bottom - inset)
        screen.shader = LinearGradient(scr.left, scr.top, scr.right, scr.bottom, Color.parseColor("#0E2A44"), Color.parseColor("#0B0B0B"), Shader.TileMode.CLAMP)
        val sr = radius * 0.45f
        canvas.drawRoundRect(scr, sr, sr, screen)

        // Camera on the top bezel.
        canvas.drawCircle(body.centerX(), body.top + inset / 2, inset * 0.18f, camera)

        // The app on screen.
        val iconSize = scr.height() * 0.34f
        val cy = scr.centerY() - scr.height() * 0.08f
        icon?.let {
            it.setBounds((scr.centerX() - iconSize / 2).toInt(), (cy - iconSize / 2).toInt(), (scr.centerX() + iconSize / 2).toInt(), (cy + iconSize / 2).toInt())
            it.draw(canvas)
        }
        if (caption.isNotEmpty()) {
            text.textSize = scr.height() * 0.085f
            canvas.drawText(TextUtils.ellipsize(caption, android.text.TextPaint(text), scr.width() * 0.8f, TextUtils.TruncateAt.END).toString(), scr.centerX(), cy + iconSize / 2 + text.textSize * 1.5f, text)
        }
        if (badge.isNotEmpty()) {
            badgeText.textSize = scr.height() * 0.07f
            val bw = badgeText.measureText(badge) + badgeText.textSize * 1.6f
            val bh = badgeText.textSize * 1.8f
            val br = RectF(scr.right - bw - inset * 0.6f, scr.top + inset * 0.6f, scr.right - inset * 0.6f, scr.top + inset * 0.6f + bh)
            canvas.drawRoundRect(br, bh / 2, bh / 2, badgeBg)
            canvas.drawText(badge, br.centerX(), br.centerY() + badgeText.textSize * 0.35f, badgeText)
        }
    }
}

/** A small "status pill": coloured dot and text. */
internal fun statusPill(ctx: Context, text: String, h: Health): LinearLayout = LinearLayout(ctx).apply {
    orientation = LinearLayout.HORIZONTAL
    gravity = Gravity.CENTER_VERTICAL
    addView(View(ctx).apply { background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(LauncherColors.health(h)) } }, LinearLayout.LayoutParams(Brand.dp(ctx, 8), Brand.dp(ctx, 8)).apply { rightMargin = Brand.dp(ctx, 8) })
    addView(Brand.text(ctx, text, 14f, Brand.MUTED, center = false).apply { maxLines = 2; ellipsize = TextUtils.TruncateAt.END })
}

/**
 * Home on a locked tablet: the time, and in the middle a small card with the tablet's Moonlit apps and "Device". A tap
 * opens an app (in lock task); touch and hold offers to lock that app in.
 */
internal class DrawerView(
    private val ctx: Context,
    private val onOpen: (String) -> Unit,
    private val onPinAsk: (String, String) -> Unit,
    private val onDevice: () -> Unit,
    private val onWifi: () -> Unit,
) {
    private val ui = Handler(Looper.getMainLooper())
    private val clock = Brand.text(ctx, "", 64f, face = Brand.SANS_LIGHT)
    private val date = Brand.text(ctx, "", 18f, Brand.MUTED)
    private val grid = GridLayout(ctx)
    private val wifi = WifiBarsView(ctx)
    private val netText = Brand.text(ctx, "", 14f, Brand.MUTED, center = false)
    private val battery = Brand.text(ctx, "", 14f, Brand.MUTED, center = false)
    private val title = Brand.text(ctx, "", 14f, Brand.MUTED, center = false)
    private var loadedAt = 0L
    private var loading = false
    private var shownKey = ""
    val view: View

    init {
        val root = FrameLayout(ctx).apply { background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(Color.parseColor("#0F1C29"), Brand.BG, Brand.BG)) }

        // Top bar: Moonlit on the left, Wi-Fi and battery on the right (the status bar is off on a locked tablet).
        val top = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; val p = Brand.dp(ctx, 24); setPadding(p, Brand.dp(ctx, 18), p, 0) }
        top.addView(Brand.dot(ctx, 14).apply { (layoutParams as LinearLayout.LayoutParams).apply { bottomMargin = 0; rightMargin = Brand.dp(ctx, 10) } })
        top.addView(title, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val net = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setOnClickListener { onWifi() } }
        net.addView(wifi, LinearLayout.LayoutParams(Brand.dp(ctx, 18), Brand.dp(ctx, 14)).apply { rightMargin = Brand.dp(ctx, 8) })
        net.addView(netText)
        top.addView(net)
        top.addView(battery, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { leftMargin = Brand.dp(ctx, 20) })
        root.addView(top, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))

        val center = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL }
        center.addView(clock)
        center.addView(date, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = Brand.dp(ctx, 36) })
        val card = FrameLayout(ctx).apply {
            background = LauncherColors.card(ctx, 28)
            val p = Brand.dp(ctx, 22)
            setPadding(p, p, p, p)
            elevation = Brand.dp(ctx, 12).toFloat()
        }
        card.addView(grid, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
        center.addView(card, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        center.addView(Brand.text(ctx, "Touch and hold an app to lock it in", 13f, Color.parseColor("#6B7076")), LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 18) })
        root.addView(center, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
        view = root
    }

    /** Called every second while the drawer is in front: clock and status always, the tiles when they may have changed. */
    fun render(nowMs: Long) {
        clock.text = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(nowMs))
        date.text = android.text.format.DateFormat.format("EEEE, d MMMM", nowMs)
        val g = ctx.graph
        title.text = listOfNotNull(g.store.deviceName?.takeIf { it.isNotBlank() }, g.store.assetTag?.takeIf { it.isNotBlank() }).distinct().joinToString(" · ").ifEmpty { "Moonlit" }
        val net = g.network.snapshot()
        wifi.offline = net.state == ConnState.OFFLINE
        wifi.level = DevicePageLogic.bars(net.rssi)
        netText.text = when (net.state) {
            ConnState.ONLINE -> net.ssid ?: "Online"
            ConnState.NO_INTERNET -> "No internet"
            ConnState.OFFLINE -> "Offline"
        }
        netText.setTextColor(if (net.state == ConnState.ONLINE) Brand.MUTED else LauncherColors.WARN)
        battery.text = DeviceInfo.battery(ctx) ?: ""
        if (!loading && nowMs - loadedAt > REFRESH_MS) load(nowMs)
    }

    /** Forces a tile reload on the next render (after a pin change, an install, a return to the drawer). */
    fun invalidateTiles() {
        loadedAt = 0
    }

    private fun load(nowMs: Long) {
        loading = true
        loadedAt = nowMs
        Thread {
            val tiles = runCatching { Launcher.tiles(ctx) }.getOrDefault(emptyList())
            val own = runCatching { ctx.packageManager.getApplicationIcon(ctx.packageName) }.getOrNull()
            ui.post {
                loading = false
                val key = tiles.joinToString(",") { it.entry.pkg + "=" + it.entry.label }
                if (key == shownKey && grid.childCount > 0) return@post
                shownKey = key
                grid.removeAllViews()
                grid.columnCount = DrawerLogic.columns(tiles.size + 1)
                for (t in tiles) grid.addView(tile(t.entry.label, t.icon, { onOpen(t.entry.pkg) }, { onPinAsk(t.entry.pkg, t.entry.label) }))
                grid.addView(tile("Device", own, onDevice, null))
            }
        }.start()
    }

    private fun tile(label: String, icon: Drawable?, onClick: () -> Unit, onLong: (() -> Unit)?): View {
        val c = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val p = Brand.dp(ctx, 12)
            setPadding(p, p, p, p)
            background = android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(Color.parseColor("#33FFFFFF")), null, GradientDrawable().apply { cornerRadius = Brand.dp(ctx, 18).toFloat(); setColor(Color.WHITE) })
            setOnClickListener { onClick() }
            if (onLong != null) setOnLongClickListener { onLong(); true }
        }
        c.addView(ImageView(ctx).apply { setImageDrawable(icon) }, LinearLayout.LayoutParams(Brand.dp(ctx, 76), Brand.dp(ctx, 76)))
        c.addView(Brand.text(ctx, label, 15f).apply { maxLines = 2; ellipsize = TextUtils.TruncateAt.END; setPadding(0, Brand.dp(ctx, 10), 0, 0) }, LinearLayout.LayoutParams(Brand.dp(ctx, 112), ViewGroup.LayoutParams.WRAP_CONTENT))
        return c
    }

    private companion object {
        const val REFRESH_MS = 15_000L
    }
}

/** Data for one device-page card, gathered off the main thread. */
internal class ConnCard(val title: String, val line: String, val health: Health, val icon: Drawable?, val wifiLevel: Int? = null, val wifiOffline: Boolean = false)
internal class Stat(val label: String, val value: String)
internal class PageModel(
    val name: String,
    val subtitle: String,
    val managed: String,
    val managedHealth: Health,
    val frameIcon: Drawable?,
    val frameCaption: String,
    val frameBadge: String,
    val cards: List<ConnCard>,
    val stats: List<Stat>,
)

/**
 * The Device page (no PIN, read-only): the tablet's name with a drawn tablet in the top-right corner showing the app it
 * runs, then its connections (MyMoonlit, Wi-Fi, each Moonlit app) as cards, then the tablet's own numbers.
 */
internal class DevicePageView(
    private val ctx: Context,
    private val onBack: () -> Unit,
    private val onSync: () -> Unit,
    private val onUnlock: () -> Unit,
    private val onShowAllApps: () -> Unit,
    private val onSettings: () -> Unit,
    private val onHelp: () -> Unit,
) {
    private val ui = Handler(Looper.getMainLooper())
    private val name = Brand.text(ctx, "", 34f, face = Brand.SANS_LIGHT, center = false)
    private val subtitle = Brand.text(ctx, "", 16f, Brand.MUTED, center = false)
    private val managedRow = FrameLayout(ctx)
    private val frame = DeviceFrameView(ctx)
    private val cards = GridLayout(ctx).apply { columnCount = 2 }
    private val stats = GridLayout(ctx).apply { columnCount = 3 }
    private val message = Brand.text(ctx, "", 15f, Brand.MUTED, center = false)
    private val back = Brand.button(ctx, "Back", primary = true) { onBack() }.apply { textSize = 17f; maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
    private val showAll = Brand.button(ctx, "Unlock this device") { onShowAllApps() }
    private var loading = false
    val view: View

    init {
        val page = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; val p = Brand.dp(ctx, 32); setPadding(p, Brand.dp(ctx, 28), p, p) }

        // Header: text on the left, the tablet drawing in the top-right corner.
        val header = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.TOP }
        val left = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        left.addView(Brand.text(ctx, "MOONLIT DEVICE", 13f, Brand.DOT, Brand.SANS_MEDIUM, center = false).apply { letterSpacing = 0.12f })
        left.addView(name, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 6) })
        left.addView(subtitle)
        left.addView(managedRow, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 12) })
        val actions = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        actions.addView(back, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1.4f).apply { rightMargin = Brand.dp(ctx, 8) })
        actions.addView(Brand.button(ctx, "Sync now") { onSync() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { rightMargin = Brand.dp(ctx, 8) })
        actions.addView(Brand.button(ctx, "Moonlit staff") { onUnlock() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f))
        left.addView(actions, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 22) })
        val actions2 = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        actions2.addView(showAll, LinearLayout.LayoutParams(0, Brand.dp(ctx, 52), 1f).apply { rightMargin = Brand.dp(ctx, 8) })
        actions2.addView(Brand.button(ctx, "Store Lock settings") { onSettings() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 52), 1f).apply { rightMargin = Brand.dp(ctx, 8) })
        actions2.addView(Brand.button(ctx, "Contact Moonlit") { onHelp() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 52), 1f))
        left.addView(actions2, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 10) })
        left.addView(message, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 10) })
        header.addView(left, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = Brand.dp(ctx, 24) })
        // The drawing takes at most a third of the width, so the buttons keep room on a portrait tablet.
        val frameW = minOf(Brand.dp(ctx, 340), ctx.resources.displayMetrics.widthPixels / 3)
        header.addView(frame, LinearLayout.LayoutParams(frameW, frameW * 236 / 340))
        page.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        page.addView(sectionTitle("Connections"))
        page.addView(cards, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        page.addView(sectionTitle("This tablet"))
        page.addView(stats, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        view = Brand.scroll(ctx, page)
    }

    private fun sectionTitle(s: String): TextView = Brand.text(ctx, s.uppercase(), 13f, Brand.MUTED, Brand.SANS_MEDIUM, center = false).apply {
        letterSpacing = 0.1f
        setPadding(Brand.dp(ctx, 4), Brand.dp(ctx, 30), 0, Brand.dp(ctx, 10))
    }

    fun setBackLabel(label: String) {
        back.text = label
    }

    /** "Unlock this device" (store code, back to the drawer) only while an app is locked in. */
    fun setPinned(pinned: Boolean) {
        showAll.visibility = if (pinned) View.VISIBLE else View.GONE
    }

    fun say(s: String) {
        message.text = s
    }

    fun refresh() {
        if (loading) return
        loading = true
        Thread {
            val m = runCatching { model() }.getOrNull()
            ui.post {
                loading = false
                if (m != null) show(m)
            }
        }.start()
    }

    private fun model(): PageModel {
        val g = ctx.graph
        val s = g.store
        val pm = ctx.packageManager
        val now = System.currentTimeMillis()
        val policy = g.policy()
        val kiosk = policy?.kiosk?.pkg
        val pinned = Launcher.pinned(ctx)
        val front = KioskState.frontPkg ?: pinned ?: kiosk
        val own = runCatching { pm.getApplicationIcon(ctx.packageName) }.getOrNull()

        val out = ArrayList<ConnCard>()
        val mh = DevicePageLogic.moonlitHealth(s.lastHeartbeatAt, now, s.revoked, s.isEnrolled)
        out += ConnCard(
            "MyMoonlit",
            when {
                !s.isEnrolled -> "Not enrolled"
                s.revoked -> "Needs re-enrollment"
                else -> "Managed · checked in ${TimeAgo.format(s.lastHeartbeatAt, now)}"
            },
            mh, own,
        )
        val net = g.network.snapshot()
        out += ConnCard(
            net.ssid ?: "Wi-Fi",
            when (net.state) {
                ConnState.ONLINE -> "Online" + (net.rssi?.let { " · ${DeviceInfo.signalWord(it)} signal" } ?: "")
                ConnState.NO_INTERNET -> "Connected, but no internet"
                ConnState.OFFLINE -> "Not connected"
            },
            when (net.state) { ConnState.ONLINE -> Health.GOOD; ConnState.NO_INTERNET -> Health.WARN; ConnState.OFFLINE -> Health.BAD },
            null, wifiLevel = DevicePageLogic.bars(net.rssi), wifiOffline = net.state == ConnState.OFFLINE,
        )
        val moonlit = Launcher.moonlitPackages(ctx)
        val apps = (listOfNotNull(kiosk) + moonlit.sorted()).distinct()
        for (pkg in apps) {
            val info = runCatching { pm.getPackageInfo(pkg, 0) }.getOrNull()
            if (info == null) {
                if (pkg == kiosk) out += ConnCard(Launcher.label(ctx, pkg).let { if (it == pkg) "Passport OS" else it }, "Not installed yet", Health.BAD, null)
                continue
            }
            if (pm.getLaunchIntentForPackage(pkg) == null) continue
            val state = when {
                pkg == pinned -> "Locked in"
                pkg == KioskState.frontPkg -> "Open"
                else -> "Ready"
            }
            out += ConnCard(Launcher.label(ctx, pkg), "Version ${info.versionName ?: "?"} · $state", Health.GOOD, runCatching { pm.getApplicationIcon(pkg) }.getOrNull())
        }

        val stats = listOf(
            Stat("Battery", DeviceInfo.battery(ctx) ?: "—"),
            Stat("Free storage", runCatching { DeviceInfo.freeStorage() }.getOrDefault("—")),
            Stat("Android", "${Build.VERSION.RELEASE} · patch ${Build.VERSION.SECURITY_PATCH}"),
            Stat("Model", "${Build.MANUFACTURER} ${Build.MODEL}".trim()),
            Stat("Serial", DeviceInfo.serial() ?: s.deviceSerial ?: "—"),
            Stat("Moonlit Agent", "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"),
        )
        val frontLabel = front?.let { Launcher.label(ctx, it) } ?: "Moonlit"
        return PageModel(
            name = s.deviceName?.takeIf { it.isNotBlank() } ?: s.assetTag ?: "This tablet",
            subtitle = listOfNotNull(s.assetTag?.takeIf { it != s.deviceName }, "${Build.MANUFACTURER} ${Build.MODEL}".trim()).joinToString(" · "),
            managed = DeviceInfo.managedState(ctx),
            managedHealth = mh,
            frameIcon = front?.let { runCatching { pm.getApplicationIcon(it) }.getOrNull() } ?: own,
            frameCaption = frontLabel,
            frameBadge = if (pinned != null) "LOCKED IN" else "",
            cards = out,
            stats = stats,
        )
    }

    private fun show(m: PageModel) {
        name.text = m.name
        subtitle.text = m.subtitle
        managedRow.removeAllViews()
        managedRow.addView(statusPill(ctx, m.managed, m.managedHealth))
        frame.icon = m.frameIcon
        frame.caption = m.frameCaption
        frame.badge = m.frameBadge
        cards.removeAllViews()
        for (c in m.cards) cards.addView(card(c))
        stats.removeAllViews()
        for (s in m.stats) stats.addView(stat(s))
    }

    @SuppressLint("SetTextI18n")
    private fun card(c: ConnCard): View {
        val v = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = LauncherColors.card(ctx, 18)
            val p = Brand.dp(ctx, 16)
            setPadding(p, p, p, p)
        }
        val iconBox = FrameLayout(ctx).apply { background = GradientDrawable().apply { cornerRadius = Brand.dp(ctx, 14).toFloat(); setColor(Color.parseColor("#232323")) } }
        if (c.wifiLevel != null) {
            iconBox.addView(WifiBarsView(ctx).apply { level = c.wifiLevel; offline = c.wifiOffline }, FrameLayout.LayoutParams(Brand.dp(ctx, 26), Brand.dp(ctx, 20), Gravity.CENTER))
        } else {
            iconBox.addView(ImageView(ctx).apply { setImageDrawable(c.icon) }, FrameLayout.LayoutParams(Brand.dp(ctx, 40), Brand.dp(ctx, 40), Gravity.CENTER))
        }
        v.addView(iconBox, LinearLayout.LayoutParams(Brand.dp(ctx, 52), Brand.dp(ctx, 52)).apply { rightMargin = Brand.dp(ctx, 14) })
        val col = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        col.addView(Brand.text(ctx, c.title, 17f, Color.WHITE, Brand.SANS_MEDIUM, center = false).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END })
        col.addView(statusPill(ctx, c.line, c.health), LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 4) })
        v.addView(col, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        v.layoutParams = GridLayout.LayoutParams(GridLayout.spec(GridLayout.UNDEFINED), GridLayout.spec(GridLayout.UNDEFINED, 1f)).apply {
            width = 0
            val m = Brand.dp(ctx, 6)
            setMargins(m, m, m, m)
        }
        return v
    }

    private fun stat(s: Stat): View {
        val v = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            background = LauncherColors.card(ctx, 16)
            val p = Brand.dp(ctx, 14)
            setPadding(p, p, p, p)
        }
        v.addView(Brand.text(ctx, s.label, 13f, Brand.MUTED, center = false))
        v.addView(Brand.text(ctx, s.value, 16f, Color.WHITE, center = false).apply { maxLines = 2; ellipsize = TextUtils.TruncateAt.END; setPadding(0, Brand.dp(ctx, 4), 0, 0) })
        v.layoutParams = GridLayout.LayoutParams(GridLayout.spec(GridLayout.UNDEFINED), GridLayout.spec(GridLayout.UNDEFINED, 1f)).apply {
            width = 0
            val m = Brand.dp(ctx, 6)
            setMargins(m, m, m, m)
        }
        return v
    }
}
