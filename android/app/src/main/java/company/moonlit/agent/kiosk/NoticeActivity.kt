package company.moonlit.agent.kiosk

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.graph
import java.lang.ref.WeakReference

/** Starts and dismisses the on-screen action notice. Safe to call from any thread. */
object NoticeController {
    @Volatile internal var current: WeakReference<NoticeActivity>? = null

    /**
     * Shows [spec] in the translucent notice activity. It is started with the lock-task options so it can appear on top
     * of the kiosk app inside lock task (the agent package is lock-task permitted). Showing again replaces the text.
     */
    fun show(ctx: Context, spec: NoticeSpec) {
        val i = Intent(ctx, NoticeActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
            .putExtra(NoticeActivity.EXTRA_TEMPLATE, spec.template)
            .putExtra(NoticeActivity.EXTRA_DURATION, spec.durationMs)
            .putExtra(NoticeActivity.EXTRA_WARNING, spec.style == NoticeStyle.WARNING)
            .putExtra(NoticeActivity.EXTRA_COUNTDOWN, spec.countdown)
            .putExtra(NoticeActivity.EXTRA_FROM_AGENT_SCREEN, KioskState.agentScreenVisible)
        runCatching { ctx.startActivity(i, Kiosk.startOptions(ctx)) }
    }

    fun dismiss() {
        val a = current?.get() ?: return
        a.runOnUiThread { a.finish() }
    }
}

/**
 * A translucent, non-focusable, non-touchable banner at the top of the screen. It never takes input from the kiosk
 * app underneath; when its time is up it closes and brings the kiosk app back to the front.
 */
class NoticeActivity : AppCompatActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var text: TextView
    private var template = ""
    private var countdown = false
    private var endAt = 0L
    private var fromAgentScreen = false
    private val tick = Runnable { update() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        )
        window.setGravity(Gravity.TOP)
        window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        val pad = (20 * resources.displayMetrics.density).toInt()
        text = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 20f
            gravity = Gravity.CENTER
            setPadding(pad, pad, pad, pad)
        }
        val frame = FrameLayout(this)
        val m = (16 * resources.displayMetrics.density).toInt()
        frame.addView(text, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { setMargins(m, m, m, 0) })
        setContentView(frame)
        NoticeController.current = WeakReference(this)
        apply(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        apply(intent)
    }

    private fun apply(i: Intent) {
        template = i.getStringExtra(EXTRA_TEMPLATE).orEmpty()
        countdown = i.getBooleanExtra(EXTRA_COUNTDOWN, false)
        fromAgentScreen = i.getBooleanExtra(EXTRA_FROM_AGENT_SCREEN, false)
        endAt = SystemClock.elapsedRealtime() + i.getLongExtra(EXTRA_DURATION, Notices.SHORT_MS)
        val bg = GradientDrawable().apply {
            cornerRadius = 20f * resources.displayMetrics.density
            setColor(if (i.getBooleanExtra(EXTRA_WARNING, false)) Color.argb(235, 176, 28, 28) else Color.argb(225, 17, 17, 17))
        }
        text.background = bg
        update()
    }

    private fun update() {
        handler.removeCallbacks(tick)
        val left = endAt - SystemClock.elapsedRealtime()
        if (left <= 0) {
            finish()
            return
        }
        val spec = NoticeSpec(template, left, countdown = countdown)
        text.text = spec.textAt(left)
        handler.postDelayed(tick, if (countdown) 250L else minOf(left, 1000L))
    }

    override fun onDestroy() {
        handler.removeCallbacks(tick)
        if (NoticeController.current?.get() === this) NoticeController.current = null
        val g = graph
        // Give focus back to the kiosk app, unless an agent screen, lost mode or support mode owns the screen now.
        if (!fromAgentScreen && !g.store.lostMode && !SupportSession.isActive(this) && !KioskState.agentScreenVisible) {
            Kiosk.focus(applicationContext)
        }
        super.onDestroy()
    }

    companion object {
        const val EXTRA_TEMPLATE = "template"
        const val EXTRA_DURATION = "durationMs"
        const val EXTRA_WARNING = "warning"
        const val EXTRA_COUNTDOWN = "countdown"
        const val EXTRA_FROM_AGENT_SCREEN = "fromAgentScreen"
    }
}
