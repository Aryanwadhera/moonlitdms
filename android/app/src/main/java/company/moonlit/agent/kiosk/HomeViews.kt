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

/** Shared look for the screens the agent draws itself: #111111, the Moonlit dot, the system sans. */
internal object Brand {
    val BG: Int = Color.parseColor("#111111")
    val DOT: Int = Color.parseColor("#1AA2F8")
    val MUTED: Int = Color.parseColor("#9AA0A6")
    val SANS: Typeface = Typeface.create("sans-serif", Typeface.NORMAL)
    val SANS_LIGHT: Typeface = Typeface.create("sans-serif-light", Typeface.NORMAL)
    val SANS_MEDIUM: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)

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

/** "Setting up Passport OS…" with live install status, a retry button after a failure, and a compact device block. */
internal class SetupView(private val ctx: Context, private val onRetry: () -> Unit) {
    private val title = Brand.text(ctx, "Setting up Passport OS…", 30f, face = Brand.SANS_LIGHT)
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
        col.addView(info, LinearLayout.LayoutParams(Brand.dp(ctx, 520), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 36) })
        view = Brand.scroll(ctx, col)
    }

    fun render(nowMs: Long) {
        val s = KioskSetup.status
        status.text = KioskSetup.describe(s, nowMs)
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
) {
    private val info = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private val message = Brand.text(ctx, "", 16f, Brand.MUTED)
    val view: View

    init {
        val col = Brand.page(ctx)
        val header = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        header.addView(Brand.dot(ctx, 28).apply { (layoutParams as LinearLayout.LayoutParams).apply { bottomMargin = 0; rightMargin = Brand.dp(ctx, 14) } })
        header.addView(Brand.text(ctx, "This tablet", 26f, face = Brand.SANS_LIGHT, center = false))
        col.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        col.addView(info, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 20) })
        col.addView(Brand.button(ctx, "Back to Passport OS", primary = true) { onBack() }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(ctx, 88)).apply { topMargin = Brand.dp(ctx, 28) })
        val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        row.addView(Brand.button(ctx, "Sync now") { onSync() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { rightMargin = Brand.dp(ctx, 8) })
        row.addView(Brand.button(ctx, "Staff exit") { onStaffExit() }, LinearLayout.LayoutParams(0, Brand.dp(ctx, 56), 1f).apply { leftMargin = Brand.dp(ctx, 8) })
        col.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 16) })
        col.addView(message, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(ctx, 16) })
        view = Brand.scroll(ctx, col)
    }

    fun refresh() {
        info.removeAllViews()
        info.addView(Brand.infoBlock(ctx, DeviceInfo.rows(ctx), 17f))
    }

    fun say(s: String) {
        message.text = s
    }
}

/** Support mode screen: time left, Settings, Wi-Fi, sync, return to kiosk, lock now. */
internal class SupportView(
    private val ctx: Context,
    private val revoked: () -> Boolean,
    private val onSettings: () -> Unit,
    private val onWifi: () -> Unit,
    private val onSync: () -> Unit,
    private val onReenroll: () -> Unit,
    private val onReturn: () -> Unit,
    private val onLockNow: () -> Unit,
) {
    private val clock = Brand.text(ctx, "", 44f, face = Brand.SANS_LIGHT)
    private val note = Brand.text(ctx, "", 16f, Brand.MUTED)
    private val buttons = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private var wasRevoked: Boolean? = null
    val view: View

    init {
        val col = Brand.page(ctx)
        col.gravity = Gravity.CENTER
        col.addView(Brand.dot(ctx, 40))
        col.addView(Brand.text(ctx, "Support mode", 26f, face = Brand.SANS_LIGHT))
        col.addView(clock)
        col.addView(note, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = Brand.dp(ctx, 16) })
        col.addView(buttons, LinearLayout.LayoutParams(Brand.dp(ctx, 420), ViewGroup.LayoutParams.WRAP_CONTENT))
        view = Brand.scroll(ctx, col)
    }

    private fun addButton(label: String, primary: Boolean = false, action: () -> Unit) {
        buttons.addView(Brand.button(ctx, label, primary, action), LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(ctx, if (primary) 64 else 52)).apply { topMargin = Brand.dp(ctx, 10) })
    }

    fun render(remainingMs: Long) {
        clock.text = SupportTiming.clock(remainingMs)
        val r = revoked()
        note.text = if (r) "Needs re-enrollment: the server no longer recognizes this agent. The kiosk keeps running with the last policy." else "The tablet locks again when the timer ends. Restrictions stay on."
        if (wasRevoked != r) {
            wasRevoked = r
            buttons.removeAllViews()
            addButton("Settings") { onSettings() }
            addButton("Wi-Fi settings") { onWifi() }
            addButton("Sync now") { onSync() }
            if (r) addButton("Re-enroll this device") { onReenroll() }
            addButton("Return to kiosk") { onReturn() }
            addButton("Lock now", primary = true) { onLockNow() }
        }
    }
}
