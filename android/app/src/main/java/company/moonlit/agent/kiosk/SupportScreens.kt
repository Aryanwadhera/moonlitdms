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
 * "Unlock this device": code prompt, then a 15 minutes / 1 hour / 4 hours choice. The entered code is checked (PBKDF2) against
 * EVERY code from the server (the device PIN plus the store's exit codes). Five wrong tries lock it for a minute, then the
 * wait doubles on every further failure up to 24 hours (persisted across reboots, shared by all codes). With no codes it
 * says how to get one.
 */
class PinActivity : AppCompatActivity() {
    private lateinit var msg: TextView
    private lateinit var input: EditText
    private lateinit var unlock: Button
    private var matched: SupportCode? = null
    private val unpin: Boolean get() = intent?.getStringExtra(EXTRA_PURPOSE) == PURPOSE_UNPIN
    /** "Leave Store Lock" (agent >= 1.6.4): the allowed apps to switch to with no code, and the code to leave Store Lock. */
    private val exit: Boolean get() = intent?.getStringExtra(EXTRA_PURPOSE) == PURPOSE_EXIT

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (exit) {
            KioskState.exitPromptOpen = true
            onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
                override fun handleOnBackPressed() = cancelExit()
            })
        }
        val col = column()
        if (exit) addSwitchRow(col)
        if (graph.supportCodes().isEmpty()) {
            col.addView(label(if (exit) "Leave Store Lock" else "Unlock this device", 26f))
            col.addView(label(SupportCodes.NO_CODE_MESSAGE, 20f))
            col.addView(Button(this).apply { text = "Close"; setOnClickListener { if (exit) cancelExit() else finish() } })
            setContentView(col)
            return
        }
        if (exit) {
            col.addView(label("Leave Store Lock", 26f))
            col.addView(label("Enter an unlock code to leave Store Lock", 18f))
        } else if (unpin) {
            col.addView(label("Show all apps", 26f))
            col.addView(label("Enter an unlock code to unlock the app that is locked in", 18f))
        } else {
            col.addView(label("Unlock this device", 26f))
            col.addView(label("Enter a store unlock code", 18f))
        }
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
        unlock = Button(this).apply { text = "Unlock"; setOnClickListener { submit() } }
        col.addView(unlock)
        col.addView(Button(this).apply { text = "Cancel"; setOnClickListener { if (exit) cancelExit() else finish() } })
        setContentView(col)
    }

    /** "Switch app": every allowed Moonlit app; a tap opens it with no code. Hidden while an app is locked in. */
    private fun addSwitchRow(col: android.widget.LinearLayout) {
        if (Launcher.pinned(this) != null) return
        val row = android.widget.LinearLayout(this).apply { orientation = android.widget.LinearLayout.HORIZONTAL; gravity = Gravity.CENTER }
        col.addView(label("Switch app", 18f))
        col.addView(row, android.widget.LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = Brand.dp(this@PinActivity, 28) })
        Thread {
            val tiles = runCatching { Launcher.tiles(this) }.getOrDefault(emptyList())
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                for (t in tiles) {
                    val c = android.widget.LinearLayout(this).apply {
                        orientation = android.widget.LinearLayout.VERTICAL
                        gravity = Gravity.CENTER_HORIZONTAL
                        val p = Brand.dp(this@PinActivity, 12)
                        setPadding(p, p, p, p)
                        setOnClickListener {
                            Launcher.open(this@PinActivity, t.entry.pkg)
                            finish()
                        }
                    }
                    c.addView(android.widget.ImageView(this).apply { setImageDrawable(t.icon) }, android.widget.LinearLayout.LayoutParams(Brand.dp(this, 64), Brand.dp(this, 64)))
                    c.addView(Brand.text(this, t.entry.label, 14f).apply { maxLines = 2 }, android.widget.LinearLayout.LayoutParams(Brand.dp(this, 104), ViewGroup.LayoutParams.WRAP_CONTENT))
                    row.addView(c)
                }
            }
        }.start()
    }

    /** Cancel in exit mode: back to the app that was in front (or the pinned app), never to the drawer. */
    private fun cancelExit() {
        finish()
        Kiosk.focus(applicationContext)
    }

    override fun onDestroy() {
        if (exit) KioskState.exitPromptOpen = false
        super.onDestroy()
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
        val codes = graph.supportCodes()
        if (codes.isEmpty()) {
            msg.text = SupportCodes.NO_CODE_MESSAGE
            return
        }
        val entered = input.text.toString()
        input.text.clear()
        unlock.isEnabled = false
        // PBKDF2 with >= 100000 iterations, once per code: keep it off the UI thread.
        Thread {
            val hit = SupportCodes.match(codes, entered)
            runOnUiThread {
                unlock.isEnabled = true
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (hit != null) {
                    lockout.recordSuccess()
                    matched = hit
                    if (unpin) {
                        // Any valid code unpins; nothing else is unlocked. Home is the drawer again.
                        // Store Lock is left: no app counts as "in front" any more, so Home shows the unlocked screens.
                        KioskState.frontPkg = null
                        Launcher.unpin(this)
                        startActivity(HomeActivity.relaunchIntent(this))
                        finish()
                    } else if (SessionLogic.entryFor(hit.id, graph.store.fullUnlockEnabled) == SessionLogic.Entry.FULL) {
                        startFull(hit)
                    } else {
                        chooseDuration(hit)
                    }
                } else {
                    lockout.recordFailure()
                    val wait = lockout.remainingMs()
                    msg.text = if (wait > 0) "Wrong code. Locked for ${formatWait(wait)}." else "Wrong code."
                }
            }
        }.start()
    }

    /** After a correct code: pick how long the kiosk stays unlocked. Nothing is unlocked before this choice. */
    private fun chooseDuration(code: SupportCode) {
        val col = column()
        col.addView(label("Unlock this device", 26f))
        col.addView(label("Unlock for:", 18f))
        for (m in SupportTiming.STAFF_CHOICES_MIN) {
            col.addView(Button(this).apply {
                text = SupportTiming.durationLabel(m)
                setOnClickListener { startUnlocked(code, m) }
            })
        }
        col.addView(Button(this).apply { text = "Cancel"; setOnClickListener { finish() } })
        setContentView(col)
    }

    /** The device PIN on a demo unit with Full unlock: opens it directly, with no duration to choose. */
    private fun startFull(code: SupportCode) {
        // Store Lock is left: no app counts as "in front" any more, so Home shows the unlocked screens.
        KioskState.frontPkg = null
        SupportSession.startFull(this, code.id, code.label)
        // The tablet's own home screen (the preferred HOME for the session), or the agent's grid when there is none.
        Launcher.goHome(this)
        finish()
    }

    private fun startUnlocked(code: SupportCode, minutes: Int) {
        // Store Lock is left: no app counts as "in front" any more, so Home shows the unlocked screens.
        KioskState.frontPkg = null
        SupportSession.start(this, minutes, "pin", code.id, code.label)
        startActivity(HomeActivity.relaunchIntent(this))
        finish()
    }

    companion object {
        const val EXTRA_PURPOSE = "purpose"
        const val PURPOSE_UNPIN = "unpin"
        const val PURPOSE_EXIT = "exit"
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
