package company.moonlit.agent.kiosk

import android.app.Activity
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.res.ResourcesCompat
import androidx.core.view.WindowCompat
import company.moonlit.agent.R

/**
 * The Moonlit design system (Moonlit One, as My Moonlit uses it: mymoonlit docs/design-system.md) for the agent's own
 * full screens (agent >= 1.7.1): light everywhere, Quicksand (500 text, 600 labels, 700 titles), #FAFAFA canvas, white
 * cards with a hairline and 12dp corners, Moonlit blue #1AA2F8, sentence case only (no uppercase or letter-spaced labels).
 * The small notices drawn over other apps keep [Brand].
 */
internal object Ui {
    val CANVAS = Color.parseColor("#FAFAFA")
    val CARD = Color.WHITE
    val SUBTLE = Color.parseColor("#F6F6F6")
    val BAND = Color.parseColor("#EEF3F7")
    val BORDER = Color.parseColor("#E4E4E4")
    val FIELD = Color.parseColor("#C6C6C6")
    val INK = Color.parseColor("#161616")
    val MUTED = Color.parseColor("#565656")
    val FAINT = Color.parseColor("#6B6B6B")
    val ACCENT = Color.parseColor("#1AA2F8")
    val ACCENT_PRESS = Color.parseColor("#0F8FE0")
    val ACCENT_TINT = Color.parseColor("#E6F5FE")
    val ACCENT_INK = Color.parseColor("#0A74B8")
    val OK = Color.parseColor("#167A3F")
    val OK_TINT = Color.parseColor("#E3F6EA")
    val WARN = Color.parseColor("#7A5600")
    val WARN_TINT = Color.parseColor("#FFF4D6")
    val BAD = Color.parseColor("#CD2B31")
    val BAD_TINT = Color.parseColor("#FDECEC")

    private var medium: Typeface? = null
    private var semibold: Typeface? = null
    private var bold: Typeface? = null

    fun medium(ctx: Context): Typeface = medium ?: (runCatching { ResourcesCompat.getFont(ctx, R.font.quicksand_medium) }.getOrNull() ?: Typeface.DEFAULT).also { medium = it }
    fun semibold(ctx: Context): Typeface = semibold ?: (runCatching { ResourcesCompat.getFont(ctx, R.font.quicksand_semibold) }.getOrNull() ?: Typeface.DEFAULT_BOLD).also { semibold = it }
    fun bold(ctx: Context): Typeface = bold ?: (runCatching { ResourcesCompat.getFont(ctx, R.font.quicksand_bold) }.getOrNull() ?: Typeface.DEFAULT_BOLD).also { bold = it }

    fun dp(ctx: Context, v: Int): Int = (v * ctx.resources.displayMetrics.density).toInt()

    enum class W { MEDIUM, SEMIBOLD, BOLD }

    fun text(ctx: Context, s: String, sp: Float, color: Int = INK, w: W = W.MEDIUM, center: Boolean = false): TextView = TextView(ctx).apply {
        text = s
        textSize = sp
        setTextColor(color)
        typeface = when (w) { W.MEDIUM -> medium(ctx); W.SEMIBOLD -> semibold(ctx); W.BOLD -> bold(ctx) }
        includeFontPadding = false
        if (center) gravity = Gravity.CENTER
    }

    fun card(ctx: Context, radiusDp: Int = 12, fill: Int = CARD, stroke: Int = BORDER): GradientDrawable = GradientDrawable().apply {
        cornerRadius = dp(ctx, radiusDp).toFloat()
        setColor(fill)
        setStroke(dp(ctx, 1), stroke)
    }

    private fun pressable(ctx: Context, base: GradientDrawable, ripple: Int): RippleDrawable =
        RippleDrawable(ColorStateList.valueOf(ripple), base, null)

    /** Solid blue pill with white text (the primary action). */
    fun primary(ctx: Context, label: String, onClick: () -> Unit): TextView = text(ctx, label, 16f, Color.WHITE, W.SEMIBOLD, center = true).apply {
        background = pressable(ctx, GradientDrawable().apply { cornerRadius = dp(ctx, 100).toFloat(); setColor(ACCENT) }, ACCENT_PRESS)
        setPadding(dp(ctx, 22), 0, dp(ctx, 22), 0)
        setOnClickListener { onClick() }
    }

    /** White pill with a hairline (secondary action). [ink] is the text colour. */
    fun secondary(ctx: Context, label: String, ink: Int = INK, onClick: () -> Unit): TextView = text(ctx, label, 15f, ink, W.SEMIBOLD, center = true).apply {
        background = pressable(ctx, GradientDrawable().apply { cornerRadius = dp(ctx, 100).toFloat(); setColor(CARD); setStroke(dp(ctx, 1), BORDER) }, SUBTLE)
        setPadding(dp(ctx, 20), 0, dp(ctx, 20), 0)
        setOnClickListener { onClick() }
    }

    /** A status chip: tinted pill with coloured text (In progress, Overdue, ...). */
    fun chip(ctx: Context, label: String, h: Health?): TextView {
        val (fg, bg) = when (h) {
            Health.GOOD -> OK to OK_TINT
            Health.WARN -> WARN to WARN_TINT
            Health.BAD -> BAD to BAD_TINT
            null -> ACCENT_INK to ACCENT_TINT
        }
        return text(ctx, label, 13f, fg, W.SEMIBOLD).apply {
            background = GradientDrawable().apply { cornerRadius = dp(ctx, 100).toFloat(); setColor(bg) }
            setPadding(dp(ctx, 10), dp(ctx, 4), dp(ctx, 10), dp(ctx, 5))
        }
    }

    /** The Moonlit mark for the agent itself: a blue dot on a white disc with a hairline (no letters, no old icon). */
    fun mark(ctx: Context): android.graphics.drawable.Drawable {
        val disc = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(CARD); setStroke(dp(ctx, 1), BORDER) }
        val dot = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(ACCENT) }
        return android.graphics.drawable.LayerDrawable(arrayOf(disc, android.graphics.drawable.InsetDrawable(dot, 0.3f)))
    }

    /** Pads [v] by the status and navigation bars (the app draws edge to edge on Android 15). */
    fun padForSystemBars(v: View) {
        val l = v.paddingLeft; val t = v.paddingTop; val r = v.paddingRight; val b = v.paddingBottom
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(v) { view, insets ->
            val bars = insets.getInsets(androidx.core.view.WindowInsetsCompat.Type.systemBars())
            view.setPadding(l + bars.left, t + bars.top, r + bars.right, b + bars.bottom)
            insets
        }
        if (v.isAttachedToWindow) v.requestApplyInsets()
        else v.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(x: View) { x.requestApplyInsets() }
            override fun onViewDetachedFromWindow(x: View) {}
        })
    }

    fun hairline(ctx: Context): View = View(ctx).apply { setBackgroundColor(BORDER) }

    fun lp(w: Int, h: Int, weight: Float = 0f, block: LinearLayout.LayoutParams.() -> Unit = {}): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(w, h, weight).apply(block)

    const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
    const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT

    /** Light system bars for the light screens, dark ones for the rest. */
    fun systemBars(a: Activity, light: Boolean) {
        val w = a.window
        @Suppress("DEPRECATION")
        run {
            w.statusBarColor = if (light) CANVAS else Brand.BG
            w.navigationBarColor = if (light) CANVAS else Brand.BG
        }
        WindowCompat.getInsetsController(w, w.decorView).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }
}
