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

/** Support PIN prompt. Five wrong tries lock it for a minute. */
class PinActivity : AppCompatActivity() {
    private lateinit var msg: TextView
    private lateinit var input: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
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
        col.addView(Button(this).apply { text = "Unlock support"; setOnClickListener { submit() } })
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
        val now = System.currentTimeMillis()
        if (store.pinLockedUntil > now) {
            msg.text = "Too many attempts. Try again in ${(store.pinLockedUntil - now) / 1000}s."
            return
        }
        val hash = graph.policy()?.adminUnlockPinHash
        if (PinVerifier.verify(input.text.toString(), hash)) {
            store.pinFailures = 0
            SupportSession.start(this)
            startActivity(Intent(this, SupportActivity::class.java))
            finish()
        } else {
            val f = store.pinFailures + 1
            store.pinFailures = f
            if (f >= 5) {
                store.pinFailures = 0
                store.pinLockedUntil = now + 60_000
            }
            msg.text = if (hash == null) "No support PIN is set." else "Wrong PIN."
            input.text.clear()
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
