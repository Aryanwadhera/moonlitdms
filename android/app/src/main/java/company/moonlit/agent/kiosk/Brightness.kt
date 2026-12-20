package company.moonlit.agent.kiosk

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.SeekBar
import company.moonlit.agent.graph

/**
 * Screen brightness (agent >= 1.7.3), set for the whole tablet with DevicePolicyManager.setSystemSetting (device owner, no
 * code, no unlock). The slider is perceptual: [BrightnessLogic] maps 0..100 to the 1..255 system value on a curve so the
 * low end stays usable.
 */
object BrightnessLogic {
    const val MIN = 1
    const val MAX = 255
    private const val GAMMA = 2.2

    fun toSystem(percent: Int): Int {
        val p = percent.coerceIn(0, 100) / 100.0
        return (MIN + Math.pow(p, GAMMA) * (MAX - MIN)).toInt().coerceIn(MIN, MAX)
    }

    fun toPercent(system: Int): Int {
        val v = (system.coerceIn(MIN, MAX) - MIN).toDouble() / (MAX - MIN)
        return Math.round(Math.pow(v, 1 / GAMMA) * 100).toInt().coerceIn(0, 100)
    }
}

object Brightness {
    fun percent(ctx: Context): Int =
        BrightnessLogic.toPercent(runCatching { Settings.System.getInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS) }.getOrDefault(128))

    /** Manual mode, then the value. Returns false when the agent is not device owner (nothing changes then). */
    fun set(ctx: Context, percent: Int): Boolean {
        val d = ctx.graph.dpm
        if (!d.isOwner) return false
        return runCatching {
            d.dpm.setSystemSetting(d.admin, Settings.System.SCREEN_BRIGHTNESS_MODE, Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL.toString())
            d.dpm.setSystemSetting(d.admin, Settings.System.SCREEN_BRIGHTNESS, BrightnessLogic.toSystem(percent).toString())
        }.isSuccess
    }
}

/** A small sun: a circle and eight rays. */
internal class SunView(ctx: Context, private val tint: Int, private val small: Boolean) : View(ctx) {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = tint; strokeCap = Paint.Cap.ROUND }

    override fun onDraw(c: Canvas) {
        val w = width.toFloat()
        val cx = w / 2
        val cy = height / 2f
        val r = w * (if (small) 0.16f else 0.2f)
        p.style = Paint.Style.FILL
        c.drawCircle(cx, cy, r, p)
        p.style = Paint.Style.STROKE
        p.strokeWidth = w * 0.08f
        val inner = r + w * 0.1f
        val outer = r + w * (if (small) 0.18f else 0.26f)
        for (i in 0 until 8) {
            val a = Math.toRadians(i * 45.0)
            c.drawLine(cx + inner * Math.cos(a).toFloat(), cy + inner * Math.sin(a).toFloat(), cx + outer * Math.cos(a).toFloat(), cy + outer * Math.sin(a).toFloat(), p)
        }
    }
}

/** Small sun, slider, big sun. Moves the tablet's brightness live. */
internal fun brightnessControl(ctx: Context, widthDp: Int): View {
    val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
    row.addView(SunView(ctx, Ui.MUTED, small = true), Ui.lp(Ui.dp(ctx, 18), Ui.dp(ctx, 18)))
    val bar = SeekBar(ctx).apply {
        max = 100
        progress = Brightness.percent(ctx)
        progressTintList = android.content.res.ColorStateList.valueOf(Ui.ACCENT)
        thumbTintList = android.content.res.ColorStateList.valueOf(Ui.ACCENT)
        progressBackgroundTintList = android.content.res.ColorStateList.valueOf(Ui.BORDER)
        contentDescription = "Brightness"
        setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(s: SeekBar, value: Int, fromUser: Boolean) {
                if (fromUser) Brightness.set(ctx, value)
            }
            override fun onStartTrackingTouch(s: SeekBar) {}
            override fun onStopTrackingTouch(s: SeekBar) {}
        })
    }
    row.addView(bar, Ui.lp(Ui.dp(ctx, widthDp), Ui.WRAP))
    row.addView(SunView(ctx, Ui.MUTED, small = false), Ui.lp(Ui.dp(ctx, 22), Ui.dp(ctx, 22)))
    // Keep in step when the brightness changed elsewhere (another screen, Android itself).
    row.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) { bar.progress = Brightness.percent(ctx) }
        override fun onViewDetachedFromWindow(v: View) {}
    })
    return row
}
