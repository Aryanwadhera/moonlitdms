package company.moonlit.agent.kiosk

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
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
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.graph
import company.moonlit.agent.net.ConnState
import java.text.DateFormat
import java.util.Date

/** Four rising bars; [level] 0..4 are lit. Grey bars and a red slash when [offline]. */
internal class WifiBarsView(ctx: Context, onColor: Int = Ui.INK, offColor: Int = Ui.BORDER) : View(ctx) {
    var level: Int = 0
        set(v) { field = v.coerceIn(0, 4); invalidate() }
    var offline: Boolean = false
        set(v) { field = v; invalidate() }
    private val on = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = onColor }
    private val off = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = offColor }
    private val slash = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Ui.BAD; strokeCap = Paint.Cap.ROUND }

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
 * A drawn landscape tablet on the Device page: a dark bezel with a soft shadow, a camera dot, and on its light screen the
 * app it is showing (icon and name), with a "Locked in" tag when an app is locked in.
 */
internal class DeviceFrameView(ctx: Context) : View(ctx) {
    var icon: Drawable? = null
        set(v) { field = v; invalidate() }
    var caption: String = ""
        set(v) { field = v; invalidate() }
    var badge: String = ""
        set(v) { field = v; invalidate() }

    private val density = ctx.resources.displayMetrics.density
    private val shadow = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE }
    private val bezel = Paint(Paint.ANTI_ALIAS_FLAG)
    private val screen = Paint(Paint.ANTI_ALIAS_FLAG)
    private val camera = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#3A3A3A") }
    private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Ui.INK; textAlign = Paint.Align.CENTER; typeface = Ui.semibold(ctx) }
    private val badgeText = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Ui.ACCENT_INK; textAlign = Paint.Align.CENTER; typeface = Ui.semibold(ctx) }
    private val badgeBg = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Ui.ACCENT_TINT }

    init {
        setLayerType(LAYER_TYPE_SOFTWARE, null) // the shadow layer needs it
    }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val pad = 16 * density
        // Landscape 16:10, centred in the view.
        var bw = w - pad * 2
        var bh = bw * 10f / 16f
        if (bh > h - pad * 2) { bh = h - pad * 2; bw = bh * 16f / 10f }
        val body = RectF((w - bw) / 2, (h - bh) / 2 - pad * 0.3f, (w + bw) / 2, (h + bh) / 2 - pad * 0.3f)
        val radius = body.height() * 0.08f

        shadow.setShadowLayer(14 * density, 0f, 6 * density, Color.argb(40, 0, 0, 0))
        canvas.drawRoundRect(body, radius, radius, shadow)
        bezel.shader = LinearGradient(0f, body.top, 0f, body.bottom, Color.parseColor("#2B2B2B"), Color.parseColor("#161616"), Shader.TileMode.CLAMP)
        canvas.drawRoundRect(body, radius, radius, bezel)

        val inset = body.height() * 0.06f
        val scr = RectF(body.left + inset, body.top + inset, body.right - inset, body.bottom - inset)
        screen.shader = LinearGradient(scr.left, scr.top, scr.left, scr.bottom, Color.WHITE, Ui.BAND, Shader.TileMode.CLAMP)
        val sr = radius * 0.45f
        canvas.drawRoundRect(scr, sr, sr, screen)
        canvas.drawCircle(body.centerX(), body.top + inset / 2, inset * 0.16f, camera)

        val iconSize = scr.height() * 0.32f
        val cy = scr.centerY() - scr.height() * 0.07f
        icon?.let {
            it.setBounds((scr.centerX() - iconSize / 2).toInt(), (cy - iconSize / 2).toInt(), (scr.centerX() + iconSize / 2).toInt(), (cy + iconSize / 2).toInt())
            it.draw(canvas)
        }
        if (caption.isNotEmpty()) {
            text.textSize = scr.height() * 0.085f
            canvas.drawText(TextUtils.ellipsize(caption, android.text.TextPaint(text), scr.width() * 0.8f, TextUtils.TruncateAt.END).toString(), scr.centerX(), cy + iconSize / 2 + text.textSize * 1.6f, text)
        }
        if (badge.isNotEmpty()) {
            badgeText.textSize = scr.height() * 0.07f
            val tw = badgeText.measureText(badge) + badgeText.textSize * 1.6f
            val th = badgeText.textSize * 1.8f
            val br = RectF(scr.right - tw - inset * 0.6f, scr.top + inset * 0.6f, scr.right - inset * 0.6f, scr.top + inset * 0.6f + th)
            canvas.drawRoundRect(br, th / 2, th / 2, badgeBg)
            canvas.drawText(badge, br.centerX(), br.centerY() + badgeText.textSize * 0.35f, badgeText)
        }
    }
}

/**
 * Home on a locked tablet (agent >= 1.7.1 look: the Moonlit design system): the time and, in the middle, one white card
 * with the tablet's Moonlit apps and "Device". A tap opens an app (in lock task); touch and hold offers to lock it in.
 */
internal class DrawerView(
    private val ctx: Context,
    private val onOpen: (String) -> Unit,
    private val onPinAsk: (String, String) -> Unit,
    private val onDevice: () -> Unit,
    private val onWifi: () -> Unit,
) {
    private val ui = Handler(Looper.getMainLooper())
    private fun dp(v: Int) = Ui.dp(ctx, v)
    private val clock = Ui.text(ctx, "", 72f, Ui.INK, Ui.W.BOLD, center = true)
    private val date = Ui.text(ctx, "", 19f, Ui.MUTED, center = true)
    private val grid = GridLayout(ctx)
    private val wifi = WifiBarsView(ctx)
    private val netText = Ui.text(ctx, "", 14f, Ui.MUTED, Ui.W.SEMIBOLD)
    private val battery = Ui.text(ctx, "", 14f, Ui.MUTED, Ui.W.SEMIBOLD)
    private val title = Ui.text(ctx, "", 15f, Ui.INK, Ui.W.SEMIBOLD)
    private var loadedAt = 0L
    private var loading = false
    private var shownKey = ""
    val view: View

    init {
        val root = FrameLayout(ctx).apply { setBackgroundColor(Ui.CANVAS) }

        val top = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(dp(28), dp(20), dp(28), 0) }
        top.addView(View(ctx).apply { background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(Ui.ACCENT) } }, Ui.lp(dp(12), dp(12)) { rightMargin = dp(10) })
        top.addView(title, Ui.lp(0, Ui.WRAP, 1f))
        // Brightness for the whole tablet, no code (agent >= 1.7.3).
        top.addView(brightnessControl(ctx, 200), Ui.lp(Ui.WRAP, Ui.WRAP) { rightMargin = dp(28) })
        val net = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setOnClickListener { onWifi() } }
        net.addView(wifi, Ui.lp(dp(18), dp(14)) { rightMargin = dp(8) })
        net.addView(netText)
        top.addView(net)
        top.addView(battery, Ui.lp(Ui.WRAP, Ui.WRAP) { leftMargin = dp(20) })
        root.addView(top, FrameLayout.LayoutParams(Ui.MATCH, Ui.WRAP, Gravity.TOP))

        val center = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL }
        center.addView(clock)
        center.addView(date, Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(6); bottomMargin = dp(36) })
        val card = FrameLayout(ctx).apply {
            background = Ui.card(ctx, 16)
            setPadding(dp(16), dp(16), dp(16), dp(16))
        }
        card.addView(grid, FrameLayout.LayoutParams(Ui.WRAP, Ui.WRAP, Gravity.CENTER))
        center.addView(card, Ui.lp(Ui.WRAP, Ui.WRAP))
        center.addView(Ui.text(ctx, "Touch and hold an app to lock it in", 14f, Ui.FAINT, center = true), Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(18) })
        root.addView(center, FrameLayout.LayoutParams(Ui.WRAP, Ui.WRAP, Gravity.CENTER))

        // Footer: the full Passport logo, then a quiet "A product of" with The Moonlit Company logo (as on Moonlit's sites).
        val foot = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL; setPadding(0, 0, 0, dp(28)) }
        foot.addView(ImageView(ctx).apply {
            setImageResource(company.moonlit.agent.R.drawable.logo_passport)
            adjustViewBounds = true
            contentDescription = "Passport"
        }, Ui.lp(Ui.WRAP, dp(30)))
        val by = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        by.addView(Ui.text(ctx, "A product of", 13f, Ui.FAINT), Ui.lp(Ui.WRAP, Ui.WRAP) { rightMargin = dp(8) })
        by.addView(ImageView(ctx).apply {
            setImageResource(company.moonlit.agent.R.drawable.logo_moonlit_company_muted)
            adjustViewBounds = true
            contentDescription = "The Moonlit Company"
        }, Ui.lp(Ui.WRAP, dp(13)))
        foot.addView(by, Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(12) })
        root.addView(foot, FrameLayout.LayoutParams(Ui.WRAP, Ui.WRAP, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL))

        Ui.padForSystemBars(root)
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
        netText.setTextColor(if (net.state == ConnState.ONLINE) Ui.MUTED else Ui.BAD)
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
            val own = Ui.mark(ctx)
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
            setPadding(dp(14), dp(14), dp(14), dp(12))
            background = android.graphics.drawable.RippleDrawable(
                android.content.res.ColorStateList.valueOf(Ui.SUBTLE), null,
                GradientDrawable().apply { cornerRadius = dp(12).toFloat(); setColor(Color.WHITE) },
            )
            setOnClickListener { onClick() }
            if (onLong != null) setOnLongClickListener { onLong(); true }
        }
        c.addView(ImageView(ctx).apply { setImageDrawable(icon) }, Ui.lp(dp(72), dp(72)))
        c.addView(Ui.text(ctx, label, 15f, Ui.INK, Ui.W.SEMIBOLD, center = true).apply { maxLines = 2; ellipsize = TextUtils.TruncateAt.END }, Ui.lp(dp(112), Ui.WRAP) { topMargin = dp(10) })
        return c
    }

    private companion object {
        const val REFRESH_MS = 15_000L
    }
}

/** Data for one connection row, gathered off the main thread. */
internal class ConnCard(val title: String, val line: String, val status: String, val health: Health, val icon: Drawable?, val wifiLevel: Int? = null, val wifiOffline: Boolean = false)
internal class Stat(val label: String, val value: String)
internal class PageModel(
    val name: String,
    val subtitle: String,
    val headline: List<Stat>,
    val frameIcon: Drawable?,
    val frameCaption: String,
    val frameBadge: String,
    val showing: String,
    val lastCheckIn: String,
    val storeLockOn: Boolean,
    val pinnedLabel: String?,
    val cards: List<ConnCard>,
    val details: List<Stat>,
)

/**
 * The Device page (no PIN, read-only; agent >= 1.7.1), in the Moonlit design system: a white top bar (the Moonlit Asset
 * Management logo, Contact Moonlit, Back to apps), a tinted header band with the tablet's name and three figures, then white cards:
 * the tablet (a drawn tablet showing the app it runs, Sync now), its connections, Store Lock, and details. The Moonlit
 * staff entry is a quiet link at the bottom (only Moonlit uses it).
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
    private fun dp(v: Int) = Ui.dp(ctx, v)
    private val name = Ui.text(ctx, "", 28f, Ui.INK, Ui.W.BOLD).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
    private val subtitle = Ui.text(ctx, "", 15f, Ui.MUTED)
    private val headline = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
    private val frame = DeviceFrameView(ctx)
    private val showing = Ui.text(ctx, "", 15f, Ui.INK, Ui.W.SEMIBOLD, center = true)
    private val checkIn = Ui.text(ctx, "", 13f, Ui.FAINT, center = true)
    private val conn = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private val lockState = FrameLayout(ctx)
    private val lockText = Ui.text(ctx, "", 14f, Ui.MUTED).apply { setLineSpacing(0f, 1.2f) }
    private val unlockButton = Ui.secondary(ctx, "Unlock this device") { onShowAllApps() }
    private val details = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private val message = Ui.text(ctx, "", 14f, Ui.ACCENT_INK).apply { visibility = View.GONE }
    private val back = Ui.primary(ctx, "Back to apps") { onBack() }
    private var loading = false
    val view: View

    init {
        val root = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Ui.CANVAS) }

        // Top bar.
        val bar = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setBackgroundColor(Ui.CARD); setPadding(dp(40), 0, dp(24), 0) }
        // The Moonlit Asset Management logo (dark ink for the light bar); the tablet's name is in the header band below.
        bar.addView(ImageView(ctx).apply {
            setImageResource(company.moonlit.agent.R.drawable.logo_asset_management_dark)
            adjustViewBounds = true
            scaleType = ImageView.ScaleType.FIT_START
            contentDescription = "The Moonlit Company Asset Management"
        }, Ui.lp(Ui.WRAP, dp(34)))
        bar.addView(View(ctx), Ui.lp(0, 1, 1f))
        bar.addView(Ui.secondary(ctx, "Contact Moonlit") { onHelp() }, Ui.lp(Ui.WRAP, dp(40)) { rightMargin = dp(10) })
        bar.addView(back, Ui.lp(Ui.WRAP, dp(40)))
        root.addView(bar, Ui.lp(Ui.MATCH, dp(64)))
        root.addView(Ui.hairline(ctx), Ui.lp(Ui.MATCH, dp(1)))

        val body = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }

        // Header band.
        val band = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setBackgroundColor(Ui.BAND); setPadding(dp(40), dp(26), dp(40), dp(26)) }
        val titles = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        titles.addView(name, Ui.lp(Ui.WRAP, Ui.WRAP))
        titles.addView(subtitle, Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(6) })
        titles.addView(message, Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(6) })
        band.addView(titles, Ui.lp(0, Ui.WRAP, 1f))
        band.addView(headline)
        body.addView(band, Ui.lp(Ui.MATCH, Ui.WRAP))

        val content = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(40), dp(28), dp(40), dp(32)) }

        // Two columns: the tablet and Store Lock on the left, connections and details on the right.
        val cols = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        val left = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        val right = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }

        val tabletCard = card()
        tabletCard.addView(cardTitle("Tablet"), Ui.lp(Ui.WRAP, Ui.WRAP))
        tabletCard.addView(frame, Ui.lp(Ui.MATCH, dp(200)) { topMargin = dp(4) })
        tabletCard.addView(showing, Ui.lp(Ui.MATCH, Ui.WRAP))
        tabletCard.addView(Ui.primary(ctx, "Sync now") { onSync() }, Ui.lp(Ui.MATCH, dp(48)) { topMargin = dp(18) })
        tabletCard.addView(checkIn, Ui.lp(Ui.MATCH, Ui.WRAP) { topMargin = dp(10) })
        tabletCard.addView(Ui.hairline(ctx), Ui.lp(Ui.MATCH, dp(1)) { topMargin = dp(18) })
        tabletCard.addView(Ui.text(ctx, "Brightness", 14f, Ui.MUTED, Ui.W.SEMIBOLD), Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(16) })
        tabletCard.addView(brightnessControl(ctx, 230), Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(10) })
        left.addView(tabletCard, Ui.lp(Ui.MATCH, Ui.WRAP))

        val lockCard = card()
        val lockHead = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        lockHead.addView(cardTitle("Store Lock"), Ui.lp(0, Ui.WRAP, 1f))
        lockHead.addView(lockState)
        lockCard.addView(lockHead, Ui.lp(Ui.MATCH, Ui.WRAP))
        lockCard.addView(lockText, Ui.lp(Ui.MATCH, Ui.WRAP) { topMargin = dp(10) })
        lockCard.addView(Ui.secondary(ctx, "Store Lock settings") { onSettings() }, Ui.lp(Ui.MATCH, dp(44)) { topMargin = dp(18) })
        lockCard.addView(unlockButton, Ui.lp(Ui.MATCH, dp(44)) { topMargin = dp(10) })
        left.addView(lockCard, Ui.lp(Ui.MATCH, Ui.WRAP) { topMargin = dp(20) })

        val connCard = card(padded = false)
        connCard.addView(cardTitle("Connections").apply { setPadding(dp(20), dp(18), dp(20), dp(14)) }, Ui.lp(Ui.MATCH, Ui.WRAP))
        connCard.addView(Ui.hairline(ctx), Ui.lp(Ui.MATCH, dp(1)))
        connCard.addView(conn, Ui.lp(Ui.MATCH, Ui.WRAP))
        right.addView(connCard, Ui.lp(Ui.MATCH, Ui.WRAP))

        val detailCard = card(padded = false)
        detailCard.addView(cardTitle("Details").apply { setPadding(dp(20), dp(18), dp(20), dp(14)) }, Ui.lp(Ui.MATCH, Ui.WRAP))
        detailCard.addView(Ui.hairline(ctx), Ui.lp(Ui.MATCH, dp(1)))
        detailCard.addView(details, Ui.lp(Ui.MATCH, Ui.WRAP))
        right.addView(detailCard, Ui.lp(Ui.MATCH, Ui.WRAP) { topMargin = dp(20) })

        cols.addView(left, Ui.lp(dp(360), Ui.WRAP) { rightMargin = dp(20) })
        cols.addView(right, Ui.lp(0, Ui.WRAP, 1f))
        content.addView(cols, Ui.lp(Ui.MATCH, Ui.WRAP))

        // Footer: who manages it, and the staff entry as a quiet link.
        val foot = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        foot.addView(Ui.text(ctx, "Managed by Moonlit", 13f, Ui.FAINT), Ui.lp(0, Ui.WRAP, 1f))
        foot.addView(Ui.text(ctx, "Moonlit staff", 14f, Ui.ACCENT_INK, Ui.W.SEMIBOLD).apply { setPadding(dp(8), dp(8), dp(8), dp(8)); setOnClickListener { onUnlock() } })
        content.addView(foot, Ui.lp(Ui.MATCH, Ui.WRAP) { topMargin = dp(20) })

        body.addView(content, Ui.lp(Ui.MATCH, Ui.WRAP))
        val scroll = ScrollView(ctx).apply { setBackgroundColor(Ui.CANVAS); isFillViewport = true; addView(body, android.view.ViewGroup.LayoutParams(Ui.MATCH, Ui.WRAP)) }
        root.addView(scroll, Ui.lp(Ui.MATCH, 0, 1f))
        Ui.padForSystemBars(root)
        view = root
    }

    private fun card(padded: Boolean = true): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        background = Ui.card(ctx)
        if (padded) setPadding(dp(20), dp(18), dp(20), dp(20))
    }

    private fun cardTitle(s: String) = Ui.text(ctx, s, 16f, Ui.INK, Ui.W.BOLD)

    fun setBackLabel(label: String) {
        back.text = label
    }

    /** "Unlock this device" (store code, back to the drawer) only while an app is locked in. */
    fun setPinned(pinned: Boolean) {
        unlockButton.visibility = if (pinned) View.VISIBLE else View.GONE
    }

    fun say(s: String) {
        message.text = s
        message.visibility = if (s.isEmpty()) View.GONE else View.VISIBLE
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
        val kiosk = g.policy()?.kiosk?.pkg
        val pinned = Launcher.pinned(ctx)
        val front = KioskState.frontPkg ?: pinned ?: kiosk
        val own = Ui.mark(ctx)

        val out = ArrayList<ConnCard>()
        val mh = DevicePageLogic.moonlitHealth(s.lastHeartbeatAt, now, s.revoked, s.isEnrolled)
        out += ConnCard(
            "My Moonlit",
            when {
                !s.isEnrolled -> "Not enrolled"
                s.revoked -> "Needs re-enrollment"
                else -> "Checked in ${TimeAgo.format(s.lastHeartbeatAt, now)}"
            },
            when (mh) { Health.GOOD -> "Connected"; Health.WARN -> "Delayed"; Health.BAD -> "Not connected" },
            mh, own,
        )
        val net = g.network.snapshot()
        out += ConnCard(
            net.ssid ?: "Wi-Fi",
            when (net.state) {
                ConnState.ONLINE -> "Wi-Fi" + (net.rssi?.let { ", ${DeviceInfo.signalWord(it)} signal" } ?: "")
                ConnState.NO_INTERNET -> "Connected, but no internet"
                ConnState.OFFLINE -> "No Wi-Fi connection"
            },
            when (net.state) { ConnState.ONLINE -> "Online"; ConnState.NO_INTERNET -> "No internet"; ConnState.OFFLINE -> "Offline" },
            when (net.state) { ConnState.ONLINE -> Health.GOOD; ConnState.NO_INTERNET -> Health.WARN; ConnState.OFFLINE -> Health.BAD },
            null, wifiLevel = DevicePageLogic.bars(net.rssi), wifiOffline = net.state == ConnState.OFFLINE,
        )
        var appCount = 0
        for (pkg in (listOfNotNull(kiosk) + Launcher.moonlitPackages(ctx).sorted()).distinct()) {
            val info = runCatching { pm.getPackageInfo(pkg, 0) }.getOrNull()
            if (info == null) {
                if (pkg == kiosk) out += ConnCard(Launcher.label(ctx, pkg).let { if (it == pkg) "Passport OS" else it }, "Installing", "Not ready", Health.WARN, null)
                continue
            }
            if (pm.getLaunchIntentForPackage(pkg) == null) continue
            appCount++
            out += ConnCard(
                Launcher.label(ctx, pkg), "Version ${info.versionName ?: "?"}",
                when { pkg == pinned -> "Locked in"; pkg == KioskState.frontPkg -> "Open"; else -> "Ready" },
                Health.GOOD, runCatching { pm.getApplicationIcon(pkg) }.getOrNull(),
            )
        }

        val model = "${Build.MANUFACTURER} ${Build.MODEL}".trim()
        return PageModel(
            name = s.deviceName?.takeIf { it.isNotBlank() } ?: s.assetTag ?: "This tablet",
            // Never repeat the title (the asset tag when the tablet has no separate name), and no "Managed by Moonlit".
            subtitle = listOfNotNull(s.assetTag?.takeIf { s.deviceName?.isNotBlank() == true && it != s.deviceName }, model).joinToString(" · "),
            headline = listOf(
                Stat(when (net.state) { ConnState.ONLINE -> "Online"; ConnState.NO_INTERNET -> "No internet"; ConnState.OFFLINE -> "Offline" }, "Wi-Fi"),
                Stat(DeviceInfo.battery(ctx)?.substringBefore(",") ?: "—", "Battery"),
                Stat(appCount.toString(), if (appCount == 1) "Moonlit app" else "Moonlit apps"),
            ),
            // Its own drawable: the drawing changes bounds, so it must never share one with a list row.
            frameIcon = front?.let { runCatching { pm.getApplicationIcon(it) }.getOrNull() }?.let { it.constantState?.newDrawable(ctx.resources)?.mutate() ?: it } ?: Ui.mark(ctx),
            frameCaption = front?.let { Launcher.label(ctx, it) } ?: "Moonlit",
            frameBadge = if (pinned != null) "Locked in" else "",
            showing = front?.let { "Showing ${Launcher.label(ctx, it)}" } ?: "Moonlit home screen",
            lastCheckIn = if (s.lastHeartbeatAt > 0) "Last checked in ${TimeAgo.format(s.lastHeartbeatAt, now)}" else "Not checked in yet",
            storeLockOn = !s.swipeToDrawer,
            pinnedLabel = pinned?.let { Launcher.label(ctx, it) },
            cards = out,
            details = listOf(
                Stat("Asset tag", s.assetTag ?: "—"),
                Stat("Model", model),
                Stat("Serial number", DeviceInfo.serial() ?: s.deviceSerial ?: "—"),
                Stat("Android", "${Build.VERSION.RELEASE}, security patch ${Build.VERSION.SECURITY_PATCH}"),
                Stat("Free storage", runCatching { DeviceInfo.freeStorage() }.getOrDefault("—")),
                Stat("Moonlit Agent", "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"),
            ),
        )
    }

    private fun show(m: PageModel) {
        name.text = m.name
        subtitle.text = m.subtitle
        headline.removeAllViews()
        m.headline.forEachIndexed { i, st ->
            if (i > 0) headline.addView(Ui.hairline(ctx), Ui.lp(dp(1), dp(40)) { leftMargin = dp(24); rightMargin = dp(24) })
            val col = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
            col.addView(Ui.text(ctx, st.label, 24f, Ui.INK, Ui.W.BOLD), Ui.lp(Ui.WRAP, Ui.WRAP))
            col.addView(Ui.text(ctx, st.value, 14f, Ui.MUTED), Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(4) })
            headline.addView(col)
        }
        frame.icon = m.frameIcon
        frame.caption = m.frameCaption
        frame.badge = m.frameBadge
        showing.text = m.showing
        checkIn.text = m.lastCheckIn
        lockState.removeAllViews()
        lockState.addView(Ui.chip(ctx, if (m.storeLockOn) "On" else "Off", if (m.storeLockOn) Health.GOOD else null))
        lockText.text = when {
            m.pinnedLabel != null -> "${m.pinnedLabel} is locked in. Nobody can leave it without a store code."
            m.storeLockOn -> "The tablet stays in the app that's open. Nobody can go back to the home screen or switch apps without a store code."
            else -> "Staff can swipe up from an app to go back to the home screen and switch apps."
        }
        conn.removeAllViews()
        m.cards.forEachIndexed { i, c ->
            if (i > 0) conn.addView(Ui.hairline(ctx), Ui.lp(Ui.MATCH, dp(1)) { leftMargin = dp(20) })
            conn.addView(row(c))
        }
        details.removeAllViews()
        m.details.forEachIndexed { i, d ->
            if (i > 0) details.addView(Ui.hairline(ctx), Ui.lp(Ui.MATCH, dp(1)) { leftMargin = dp(20) })
            val r = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(dp(20), dp(13), dp(20), dp(13)) }
            r.addView(Ui.text(ctx, d.label, 14f, Ui.MUTED), Ui.lp(dp(150), Ui.WRAP))
            r.addView(Ui.text(ctx, d.value, 14f, Ui.INK, Ui.W.SEMIBOLD).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }, Ui.lp(0, Ui.WRAP, 1f))
            details.addView(r)
        }
    }

    private fun row(c: ConnCard): View {
        val v = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(dp(20), dp(13), dp(20), dp(13)) }
        val iconBox = FrameLayout(ctx).apply { background = Ui.card(ctx, 10, Ui.SUBTLE, Ui.BORDER) }
        if (c.wifiLevel != null) {
            iconBox.addView(WifiBarsView(ctx).apply { level = c.wifiLevel; offline = c.wifiOffline }, FrameLayout.LayoutParams(dp(20), dp(16), Gravity.CENTER))
        } else {
            iconBox.addView(ImageView(ctx).apply { setImageDrawable(c.icon) }, FrameLayout.LayoutParams(dp(32), dp(32), Gravity.CENTER))
        }
        v.addView(iconBox, Ui.lp(dp(42), dp(42)) { rightMargin = dp(14) })
        val col = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        col.addView(Ui.text(ctx, c.title, 15f, Ui.INK, Ui.W.SEMIBOLD).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }, Ui.lp(Ui.WRAP, Ui.WRAP))
        col.addView(Ui.text(ctx, c.line, 13f, Ui.MUTED).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }, Ui.lp(Ui.WRAP, Ui.WRAP) { topMargin = dp(3) })
        v.addView(col, Ui.lp(0, Ui.WRAP, 1f))
        v.addView(Ui.chip(ctx, c.status, c.health))
        return v
    }
}
