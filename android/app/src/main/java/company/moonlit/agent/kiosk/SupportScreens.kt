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
 * The Moonlit code screen (agent >= 1.7.0): a custom keypad with three purposes.
 *  - [CodeRoles.Purpose.DRAWER] "Unlock this device": a store code or a staff code releases a locked-in app and goes to
 *    the Moonlit drawer. Opened by the kiosk app's Unlock and the Device page's "Show all apps".
 *  - [CodeRoles.Purpose.STAFF] "Moonlit staff": only a staff code (the Moonlit staff code or the device PIN) opens the
 *    Android OS (Full unlock on a demo unit with it enabled, else 15 min / 1 h / 4 h). Only the agent's own screens open it.
 *  - [CodeRoles.Purpose.SETTINGS] "Store Lock settings": any code, then the swipe-up switch.
 * Every code is checked (PBKDF2) against every accepted code. Five wrong tries lock it for a minute, then the wait doubles
 * on every further failure up to 24 hours (persisted, shared by all codes).
 */
class PinActivity : AppCompatActivity() {
    private lateinit var msg: TextView
    private lateinit var dots: LinearLayout
    private val entered = StringBuilder()
    private var checking = false
    private val purpose: CodeRoles.Purpose
        get() = when (intent?.getStringExtra(EXTRA_PURPOSE)) {
            PURPOSE_DRAWER, PURPOSE_UNPIN -> CodeRoles.Purpose.DRAWER
            PURPOSE_SETTINGS -> CodeRoles.Purpose.SETTINGS
            else -> CodeRoles.Purpose.STAFF
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val (title, subtitle) = when (purpose) {
            CodeRoles.Purpose.DRAWER -> "Unlock this device" to "Enter the store code to go to the home screen"
            CodeRoles.Purpose.SETTINGS -> "Store Lock settings" to "Enter the store code to change settings"
            CodeRoles.Purpose.STAFF -> "Moonlit staff" to "Enter the Moonlit staff code to open the tablet"
        }
        val col = Brand.page(this).apply { gravity = Gravity.CENTER }
        col.addView(Brand.dot(this, 36))
        col.addView(Brand.text(this, title, 30f, face = Brand.SANS_LIGHT))
        col.addView(Brand.text(this, subtitle, 16f, Brand.MUTED).apply { setPadding(0, Brand.dp(this@PinActivity, 6), 0, 0) })
        if (CodeRoles.forPurpose(graph.supportCodes(), purpose).isEmpty()) {
            col.addView(Brand.text(this, SupportCodes.NO_CODE_MESSAGE, 18f).apply { setPadding(0, Brand.dp(this@PinActivity, 24), 0, 0) })
            col.addView(Brand.button(this, "Close", primary = true) { finish() }, LinearLayout.LayoutParams(Brand.dp(this, 280), Brand.dp(this, 60)).apply { topMargin = Brand.dp(this@PinActivity, 28) })
            setContentView(col)
            return
        }
        dots = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER; minimumHeight = Brand.dp(this@PinActivity, 28) }
        col.addView(dots, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(this, 28)).apply { topMargin = Brand.dp(this@PinActivity, 28) })
        msg = Brand.text(this, "", 15f, Brand.MUTED)
        col.addView(msg, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(this, 28)).apply { topMargin = Brand.dp(this@PinActivity, 8) })
        col.addView(keypad(), LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(this@PinActivity, 12) })
        col.addView(Brand.button(this, "Cancel") { finish() }, LinearLayout.LayoutParams(Brand.dp(this, 280), Brand.dp(this, 52)).apply { topMargin = Brand.dp(this@PinActivity, 20) })
        setContentView(col)
        renderDots()
    }

    /** 1 2 3 / 4 5 6 / 7 8 9 / ⌫ 0 →, round keys in the Moonlit style. */
    private fun keypad(): android.widget.GridLayout {
        val g = android.widget.GridLayout(this).apply { columnCount = 3 }
        val keys = listOf("1", "2", "3", "4", "5", "6", "7", "8", "9", "⌫", "0", "→")
        for (k in keys) {
            val size = Brand.dp(this, 76)
            val b = TextView(this).apply {
                text = k
                gravity = Gravity.CENTER
                textSize = if (k == "→" || k == "⌫") 24f else 30f
                typeface = Brand.SANS_LIGHT
                setTextColor(if (k == "→") Color.parseColor("#06121F") else Color.WHITE)
                background = android.graphics.drawable.RippleDrawable(
                    android.content.res.ColorStateList.valueOf(Color.parseColor("#44FFFFFF")),
                    android.graphics.drawable.GradientDrawable().apply { shape = android.graphics.drawable.GradientDrawable.OVAL; setColor(if (k == "→") Brand.DOT else Color.parseColor("#1F1F1F")) },
                    null,
                )
                setOnClickListener { press(k) }
            }
            g.addView(b, android.widget.GridLayout.LayoutParams().apply {
                width = size; height = size
                val m = Brand.dp(this@PinActivity, 9)
                setMargins(m, m, m, m)
            })
        }
        return g
    }

    private fun press(k: String) {
        if (checking) return
        when (k) {
            "⌫" -> if (entered.isNotEmpty()) entered.setLength(entered.length - 1)
            "→" -> { submit(); return }
            else -> if (entered.length < MAX_DIGITS) entered.append(k)
        }
        msg.text = ""
        renderDots()
    }

    private fun renderDots() {
        dots.removeAllViews()
        val n = maxOf(4, entered.length)
        for (i in 0 until n) {
            dots.addView(android.view.View(this).apply {
                background = android.graphics.drawable.GradientDrawable().apply {
                    shape = android.graphics.drawable.GradientDrawable.OVAL
                    if (i < entered.length) setColor(Brand.DOT) else { setColor(Color.TRANSPARENT); setStroke(Brand.dp(this@PinActivity, 2), Color.parseColor("#3A3A3A")) }
                }
            }, LinearLayout.LayoutParams(Brand.dp(this, 14), Brand.dp(this, 14)).apply { val m = Brand.dp(this@PinActivity, 7); setMargins(m, 0, m, 0) })
        }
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
        val lockout = PinLockout(graph.store.kvStore)
        val remaining = lockout.remainingMs()
        if (remaining > 0) {
            msg.text = "Too many attempts. Try again in ${formatWait(remaining)}."
            return
        }
        if (entered.isEmpty()) return
        val codes = CodeRoles.forPurpose(graph.supportCodes(), purpose)
        val code = entered.toString()
        entered.setLength(0)
        renderDots()
        checking = true
        msg.text = "Checking…"
        // PBKDF2 with >= 100000 iterations, once per code: keep it off the UI thread.
        Thread {
            val hit = SupportCodes.match(codes, code)
            runOnUiThread {
                checking = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (hit == null) {
                    lockout.recordFailure()
                    val wait = lockout.remainingMs()
                    msg.text = if (wait > 0) "Wrong code. Locked for ${formatWait(wait)}." else "Wrong code."
                    return@runOnUiThread
                }
                lockout.recordSuccess()
                when (purpose) {
                    CodeRoles.Purpose.DRAWER -> {
                        // Releases a locked-in app and goes to the Moonlit drawer. Never opens the Android OS.
                        Launcher.unpin(this)
                        startActivity(HomeActivity.relaunchIntent(this))
                        finish()
                    }
                    CodeRoles.Purpose.SETTINGS -> showSettings()
                    CodeRoles.Purpose.STAFF ->
                        if (SessionLogic.entryFor(hit.id, graph.store.fullUnlockEnabled) == SessionLogic.Entry.FULL) startFull(hit) else chooseDuration(hit)
                }
            }
        }.start()
    }

    /** Store Lock settings, after a code: the swipe-up switch. */
    private fun showSettings() {
        val col = Brand.page(this).apply { gravity = Gravity.CENTER }
        col.addView(Brand.dot(this, 36))
        col.addView(Brand.text(this, "Store Lock settings", 30f, face = Brand.SANS_LIGHT))
        val state = Brand.text(this, "", 17f, Brand.MUTED).apply { setPadding(0, Brand.dp(this@PinActivity, 8), 0, 0) }
        col.addView(state)
        val toggle = Brand.button(this, "", primary = true) {}
        fun render() {
            val on = graph.store.swipeToDrawer
            state.text = if (on) "Swipe up from an app goes to the home screen." else "Swipe up is off: the tablet stays in the app that is open."
            toggle.text = if (on) "Turn off swipe up" else "Turn on swipe up"
        }
        toggle.setOnClickListener {
            graph.store.swipeToDrawer = !graph.store.swipeToDrawer
            render()
        }
        render()
        col.addView(toggle, LinearLayout.LayoutParams(Brand.dp(this, 420), Brand.dp(this, 68)).apply { topMargin = Brand.dp(this@PinActivity, 28) })
        col.addView(Brand.button(this, "Done") { finish() }, LinearLayout.LayoutParams(Brand.dp(this, 420), Brand.dp(this, 56)).apply { topMargin = Brand.dp(this@PinActivity, 12) })
        setContentView(col)
    }

    /** After a staff code on a store tablet: how long the Android OS stays open. Nothing is unlocked before this choice. */
    private fun chooseDuration(code: SupportCode) {
        val col = Brand.page(this).apply { gravity = Gravity.CENTER }
        col.addView(Brand.dot(this, 36))
        col.addView(Brand.text(this, "Open the tablet for", 28f, face = Brand.SANS_LIGHT))
        for (m in SupportTiming.STAFF_CHOICES_MIN) {
            col.addView(Brand.button(this, SupportTiming.durationLabel(m), primary = m == SupportTiming.STAFF_CHOICES_MIN.first()) { startUnlocked(code, m) },
                LinearLayout.LayoutParams(Brand.dp(this, 380), Brand.dp(this, 60)).apply { topMargin = Brand.dp(this@PinActivity, 14) })
        }
        col.addView(Brand.button(this, "Cancel") { finish() }, LinearLayout.LayoutParams(Brand.dp(this, 380), Brand.dp(this, 52)).apply { topMargin = Brand.dp(this@PinActivity, 22) })
        setContentView(col)
    }

    /** A staff code on a demo unit with Full unlock: opens it directly, with no duration to choose. */
    private fun startFull(code: SupportCode) {
        KioskState.frontPkg = null
        SupportSession.startFull(this, code.id, code.label)
        // The tablet's own home screen (the preferred HOME for the session), or the agent's grid when there is none.
        Launcher.goHome(this)
        finish()
    }

    private fun startUnlocked(code: SupportCode, minutes: Int) {
        KioskState.frontPkg = null
        SupportSession.start(this, minutes, "pin", code.id, code.label)
        startActivity(HomeActivity.relaunchIntent(this))
        finish()
    }

    companion object {
        const val EXTRA_PURPOSE = "purpose"
        const val PURPOSE_STAFF = "staff"
        const val PURPOSE_DRAWER = "drawer"
        const val PURPOSE_SETTINGS = "settings"
        /** Older name for [PURPOSE_DRAWER]. */
        const val PURPOSE_UNPIN = "unpin"
        const val MAX_DIGITS = 12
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
