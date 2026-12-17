package company.moonlit.agent.kiosk

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.graph

internal fun AppCompatActivity.column(): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.VERTICAL
    gravity = Gravity.CENTER
    setPadding(48, 48, 48, 48)
    setBackgroundColor(Color.parseColor("#111111"))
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
 * Support PIN prompt, then a 5/10/30 minute choice. PBKDF2 check against the server-provided `supportPin`. Five wrong tries lock it for a minute,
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
                    chooseDuration()
                } else {
                    lockout.recordFailure()
                    val wait = lockout.remainingMs()
                    msg.text = if (wait > 0) "Wrong PIN. Locked for ${formatWait(wait)}." else "Wrong PIN."
                }
            }
        }.start()
    }

    /** After a correct PIN: staff pick how long lock task stays off. Nothing is unlocked before this choice. */
    private fun chooseDuration() {
        val col = column()
        col.addView(label("Support mode", 26f))
        col.addView(label("Lock task turns off for:", 18f))
        for (m in SupportTiming.STAFF_CHOICES_MIN) {
            col.addView(Button(this).apply {
                text = "$m minutes"
                setOnClickListener { startSupport(m) }
            })
        }
        col.addView(Button(this).apply { text = "Cancel"; setOnClickListener { finish() } })
        setContentView(col)
    }

    private fun startSupport(minutes: Int) {
        SupportSession.start(this, minutes, "pin")
        startActivity(HomeActivity.relaunchIntent(this))
        finish()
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
                startActivity(HomeActivity.relaunchIntent(this@LostActivity))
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
