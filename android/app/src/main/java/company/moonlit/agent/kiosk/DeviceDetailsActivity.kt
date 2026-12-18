package company.moonlit.agent.kiosk

import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.graph
import company.moonlit.agent.net.DmsException
import company.moonlit.agent.net.UnauthorizedException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.io.IOException

/**
 * Unlocked mode only: everything Moonlit knows about this tablet (warranty, insurance, data plans) from
 * `GET /agent/v1/device-info`, plus live facts the tablet reports itself. Read-only. It is reachable only from the
 * unlocked home screen and closes itself the moment the unlocked session ends (timeout, Lock now, reboot, remote relock),
 * then sends HOME to relock as usual.
 */
class DeviceDetailsActivity : AppCompatActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var job: Job? = null
    private lateinit var content: LinearLayout
    private lateinit var live: LinearLayout
    private lateinit var refresh: TextView
    private var lastGood: List<DetailsSection>? = null
    private val tick = object : Runnable {
        override fun run() {
            if (!stillUnlocked()) return
            live.removeAllViews()
            addSection(live, DetailsSection("This tablet, right now", DeviceInfo.liveRows(this@DeviceDetailsActivity)))
            handler.postDelayed(this, 5_000)
        }
    }
    private val guard = object : Runnable {
        override fun run() {
            if (stillUnlocked()) handler.postDelayed(this, 1_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!Kiosk.unlockedNow(this)) {
            finish()
            return
        }
        val page = Brand.page(this)
        page.gravity = Gravity.START
        val header = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        header.addView(Brand.dot(this, 28).apply { (layoutParams as LinearLayout.LayoutParams).apply { bottomMargin = 0; rightMargin = Brand.dp(this@DeviceDetailsActivity, 14) } })
        header.addView(Brand.text(this, "Device details", 26f, face = Brand.SANS_LIGHT, center = false), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        refresh = Brand.button(this, "Refresh") { load() }
        header.addView(refresh, LinearLayout.LayoutParams(Brand.dp(this, 120), Brand.dp(this, 48)).apply { rightMargin = Brand.dp(this@DeviceDetailsActivity, 8) })
        header.addView(Brand.button(this, "Back") { finish() }, LinearLayout.LayoutParams(Brand.dp(this, 100), Brand.dp(this, 48)))
        page.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        page.addView(
            Brand.button(this, "Contact Moonlit") { startActivity(Intent(this, HelpActivity::class.java)) },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(this, 52)).apply { topMargin = Brand.dp(this@DeviceDetailsActivity, 12) },
        )
        content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.addView(content, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(this@DeviceDetailsActivity, 16) })
        live = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.addView(live, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        setContentView(Brand.scroll(this, page))
        load()
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
        if (!stillUnlocked()) return
        handler.removeCallbacks(tick)
        handler.removeCallbacks(guard)
        handler.post(tick)
        handler.post(guard)
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        handler.removeCallbacks(tick)
        handler.removeCallbacks(guard)
        super.onPause()
    }

    override fun onDestroy() {
        scope.cancel()
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    /** False (and the screen closes) once the unlocked session is over. Also makes sure an expired session relocks. */
    private fun stillUnlocked(): Boolean {
        runCatching { SupportSession.reconcile(this, relaunch = false) }
        if (Kiosk.unlockedNow(this)) return true
        if (!isFinishing) {
            finish()
            runCatching { startActivity(HomeActivity.relaunchIntent(this)) }
        }
        return false
    }

    private fun load() {
        if (!stillUnlocked()) return
        job?.cancel()
        refresh.isEnabled = false
        if (lastGood == null) showLoading()
        job = scope.launch {
            try {
                val body = graph.client.deviceInfo()
                val sections = DeviceDetailsFormat.sections(body, System.currentTimeMillis())
                lastGood = sections
                render(sections, null)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                val revoked = (e as? UnauthorizedException)?.revoked == true
                val offline = e is IOException && e !is DmsException
                val msg = DeviceDetailsFormat.errorMessage((e as? DmsException)?.httpCode, revoked, offline)
                if (lastGood != null) render(lastGood!!, "$msg Showing the last details.") else showError(msg)
            } finally {
                refresh.isEnabled = true
            }
        }
    }

    private fun showLoading() {
        content.removeAllViews()
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(0, Brand.dp(this@DeviceDetailsActivity, 48), 0, Brand.dp(this@DeviceDetailsActivity, 48)) }
        box.addView(ProgressBar(this).apply { isIndeterminate = true })
        box.addView(Brand.text(this, "Loading device details…", 18f, Brand.MUTED).apply { setPadding(0, Brand.dp(this@DeviceDetailsActivity, 16), 0, 0) })
        content.addView(box, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }

    private fun showError(message: String) {
        content.removeAllViews()
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(0, Brand.dp(this@DeviceDetailsActivity, 40), 0, Brand.dp(this@DeviceDetailsActivity, 40)) }
        box.addView(Brand.text(this, message, 19f))
        box.addView(Brand.button(this, "Retry", primary = true) { load() }, LinearLayout.LayoutParams(Brand.dp(this, 220), Brand.dp(this, 60)).apply { topMargin = Brand.dp(this@DeviceDetailsActivity, 20) })
        content.addView(box, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }

    private fun render(sections: List<DetailsSection>, warning: String?) {
        content.removeAllViews()
        if (warning != null) {
            content.addView(Brand.text(this, warning, 15f, Color.parseColor("#F2B84B"), center = false).apply { setPadding(0, 0, 0, Brand.dp(this@DeviceDetailsActivity, 8)) })
        }
        for (s in sections) addSection(content, s)
    }

    private fun addSection(parent: LinearLayout, s: DetailsSection) {
        parent.addView(
            Brand.text(this, s.title.uppercase(), 13f, Brand.DOT, Brand.SANS_MEDIUM, center = false).apply {
                letterSpacing = 0.08f
                setPadding(Brand.dp(this@DeviceDetailsActivity, 4), Brand.dp(this@DeviceDetailsActivity, 20), 0, Brand.dp(this@DeviceDetailsActivity, 8))
            },
        )
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val p = Brand.dp(this@DeviceDetailsActivity, 16)
            setPadding(p, Brand.dp(this@DeviceDetailsActivity, 10), p, Brand.dp(this@DeviceDetailsActivity, 10))
            background = GradientDrawable().apply { cornerRadius = Brand.dp(this@DeviceDetailsActivity, 14).toFloat(); setColor(Color.parseColor("#1B1B1B")) }
        }
        if (s.rows.isNotEmpty()) card.addView(Brand.infoBlock(this, s.rows, 17f))
        s.note?.let { card.addView(Brand.text(this, it, 16f, Brand.MUTED, center = false).apply { setPadding(0, Brand.dp(this@DeviceDetailsActivity, 6), 0, Brand.dp(this@DeviceDetailsActivity, 6)) }) }
        parent.addView(card, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }
}
