package company.moonlit.agent.kiosk

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.graph
import company.moonlit.agent.sync.AgentService
import java.text.DateFormat
import java.util.Date

internal fun AppCompatActivity.column(): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.VERTICAL
    gravity = Gravity.CENTER
    setPadding(48, 48, 48, 48)
    setBackgroundColor(Color.parseColor("#0B1020"))
    layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
}

internal fun AppCompatActivity.label(text: String, size: Float = 18f): TextView = TextView(this).apply {
    this.text = text
    textSize = size
    setTextColor(Color.WHITE)
    gravity = Gravity.CENTER
    setPadding(0, 12, 0, 12)
}

/**
 * Support PIN prompt. PBKDF2 check against the server-provided `supportPin`. Five wrong tries lock it for a minute,
 * then the wait doubles on every further failure up to 24 hours (persisted across reboots). With no `supportPin`
 * the support exit is disabled and this screen closes immediately.
 */
class PinActivity : AppCompatActivity() {
    private lateinit var msg: TextView
    private lateinit var input: EditText
    private lateinit var unlock: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (graph.supportPin() == null) {
            finish()
            return
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val col = column()
        col.addView(label("Support PIN", 26f))
        input = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            textSize = 28f
            minWidth = 400
        }
        col.addView(input)
        msg = label("")
        col.addView(msg)
        unlock = Button(this).apply { text = "Unlock support"; setOnClickListener { submit() } }
        col.addView(unlock)
        col.addView(Button(this).apply { text = "Cancel"; setOnClickListener { finish() } })
        setContentView(col)
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        super.onPause()
    }

    private fun submit() {
        val store = graph.store
        val lockout = PinLockout(store.kvStore)
        val remaining = lockout.remainingMs()
        if (remaining > 0) {
            msg.text = "Too many attempts. Try again in ${formatWait(remaining)}."
            return
        }
        val pin = graph.supportPin()
        if (pin == null) {
            msg.text = "Support access is not available."
            return
        }
        val entered = input.text.toString()
        input.text.clear()
        unlock.isEnabled = false
        // PBKDF2 with >= 100000 iterations: keep it off the UI thread.
        Thread {
            val ok = pin.verify(entered)
            runOnUiThread {
                unlock.isEnabled = true
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (ok) {
                    lockout.recordSuccess()
                    SupportSession.start(this)
                    startActivity(Intent(this, SupportActivity::class.java))
                    finish()
                } else {
                    lockout.recordFailure()
                    val wait = lockout.remainingMs()
                    msg.text = if (wait > 0) "Wrong PIN. Locked for ${formatWait(wait)}." else "Wrong PIN."
                }
            }
        }.start()
    }

    private fun formatWait(ms: Long): String {
        val s = (ms + 999) / 1000
        return when {
            s >= 3600 -> "${(s + 3599) / 3600} h"
            s >= 60 -> "${(s + 59) / 60} min"
            else -> "$s s"
        }
    }
}

/**
 * Support screen, open for five minutes after a correct PIN: status, Wi-Fi settings, sync now.
 * Intentionally has no way to unenroll, factory reset, or disable the kiosk.
 */
class SupportActivity : AppCompatActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var info: TextView
    private val tick = object : Runnable {
        override fun run() {
            val left = graph.store.supportUntil - System.currentTimeMillis()
            if (left <= 0) {
                SupportSession.end(this@SupportActivity)
                finish()
                return
            }
            info.text = statusText(left / 1000)
            handler.postDelayed(this, 1000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!SupportSession.isActive(this)) {
            finish()
            return
        }
        val col = column()
        col.addView(label("Moonlit support", 26f))
        info = label("", 16f)
        col.addView(info)
        col.addView(Button(this).apply {
            text = "Wi-Fi settings"
            setOnClickListener { runCatching { startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) } }
        })
        if (graph.store.revoked) {
            // Only the support screen shows this. The kiosk keeps running under the last applied policy.
            col.addView(Button(this).apply {
                text = "Re-enroll this device"
                setOnClickListener { startActivity(Intent(this@SupportActivity, company.moonlit.agent.setup.EnrollActivity::class.java)) }
            })
        }
        col.addView(Button(this).apply {
            text = "Sync now"
            setOnClickListener { AgentService.requestSync(this@SupportActivity) }
        })
        col.addView(Button(this).apply {
            text = "Back to kiosk"
            setOnClickListener { SupportSession.end(this@SupportActivity); finish() }
        })
        setContentView(col)
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
        handler.post(tick)
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        handler.removeCallbacks(tick)
        super.onPause()
    }

    private fun statusText(secondsLeft: Long): String {
        val s = graph.store
        val last = if (s.lastHeartbeatAt == 0L) "never" else DateFormat.getTimeInstance().format(Date(s.lastHeartbeatAt))
        return buildString {
            if (s.revoked) appendLine("Needs re-enrollment: the server no longer recognizes this agent.\nThe kiosk keeps running with the last policy.\n")
            appendLine("Asset tag: ${s.assetTag ?: "unknown"}")
            appendLine("Agent ${BuildConfig.VERSION_NAME}")
            appendLine("Last sync: $last")
            appendLine("Policy applied: v${s.policyVersionApplied}")
            appendLine("Session ends in ${secondsLeft}s")
        }
    }
}

/** Full-screen message for the `show_message` command. Dismissible. */
class MessageActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val col = column()
        col.addView(label(intent.getStringExtra(EXTRA_TEXT).orEmpty().take(300), 28f))
        col.addView(Button(this).apply { text = "OK"; setOnClickListener { finish() } })
        setContentView(col)
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        super.onPause()
    }

    companion object {
        const val EXTRA_TEXT = "text"
    }
}

/** Lost mode: its own lock-task screen with the owner's message and phone number. Not dismissible. */
class LostActivity : AppCompatActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private val check = object : Runnable {
        override fun run() {
            if (!graph.store.lostMode) {
                runCatching { stopLockTask() }
                startActivity(Intent(this@LostActivity, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                finish()
                return
            }
            handler.postDelayed(this, 5_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {} // not dismissible
        })
        val s = graph.store
        val col = column()
        col.addView(label("This tablet is lost", 32f))
        col.addView(label(s.lostMessage ?: "Please return this device to Moonlit.", 22f))
        s.lostPhone?.takeIf { it.isNotBlank() }?.let { col.addView(label("Call: $it", 28f)) }
        setContentView(col)
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
        if (graph.dpm.dpm.isLockTaskPermitted(packageName)) runCatching { startLockTask() }
        handler.post(check)
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        handler.removeCallbacks(check)
        super.onPause()
    }
}
