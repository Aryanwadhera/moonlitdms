package company.moonlit.agent.kiosk

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.PixelFormat
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import company.moonlit.agent.graph

/**
 * A transparent 72dp touch target in the bottom-right corner, drawn over the kiosk app, so the
 * 7-tap support gesture works while the kiosk is in front. Needs the "display over other apps" permission
 * (the agent requests it for itself as device owner); without it the gesture only works on the agent's
 * own screens (see README, "unverified").
 */
class CornerOverlay(private val ctx: Context) {
    private val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val detector = CornerTapDetector()
    private var view: View? = null

    @SuppressLint("ClickableViewAccessibility")
    fun show() {
        if (view != null || !Settings.canDrawOverlays(ctx)) return
        val size = (72 * ctx.resources.displayMetrics.density).toInt()
        val v = View(ctx)
        v.setOnTouchListener { _, ev ->
            if (ev.action == MotionEvent.ACTION_DOWN && detector.onTap(System.currentTimeMillis()) && ctx.graph.supportPin() != null) {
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

    fun hide() {
        view?.let { runCatching { wm.removeView(it) } }
        view = null
    }
}
