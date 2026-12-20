package company.moonlit.agent.kiosk

import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.graph

/**
 * What an app (Passport OS's Unlock, or a swipe up from the bottom edge) opens while the tablet is in Store Lock
 * (agent >= 1.6.5). It never unlocks the tablet: only the agent's own Device page can do that, with a code.
 *  - Not locked in: **Go to Home Screen** (the Moonlit drawer, no code) and **Lock <app>** (locks that app in, so a
 *    swipe up no longer leaves it).
 *  - Locked in: **Unlock <app>** takes an unlock code and only releases the app (Home is the drawer again).
 */
class AppSheetActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        KioskState.exitPromptOpen = true
        val pinned = Launcher.pinned(this)
        val app = pinned ?: KioskState.frontPkg ?: graph.policy()?.kiosk?.pkg
        val label = app?.let { Launcher.label(this, it) } ?: "this app"

        val col = Brand.page(this).apply { gravity = Gravity.CENTER }
        col.addView(Brand.dot(this, 40))
        fun add(v: android.view.View, h: Int, top: Int) =
            col.addView(v, LinearLayout.LayoutParams(Brand.dp(this, 440), Brand.dp(this, h)).apply { topMargin = Brand.dp(this@AppSheetActivity, top) })

        if (pinned != null) {
            col.addView(Brand.text(this, "$label is locked in", 28f, face = Brand.SANS_LIGHT))
            col.addView(Brand.text(this, "A swipe up stays in $label. Enter an unlock code to unlock it.", 16f, Brand.MUTED))
            add(Brand.button(this, "Unlock $label", primary = true) {
                startActivity(Intent(this, PinActivity::class.java).putExtra(PinActivity.EXTRA_PURPOSE, PinActivity.PURPOSE_UNPIN), Kiosk.startOptions(this))
                finish()
            }, 72, 32)
        } else {
            col.addView(Brand.text(this, label, 28f, face = Brand.SANS_LIGHT))
            add(Brand.button(this, "Go to Home Screen", primary = true) {
                startActivity(HomeActivity.relaunchIntent(this)) // the drawer, no code
                finish()
            }, 72, 32)
            if (app != null) {
                add(Brand.button(this, "Lock $label") {
                    // Locks the app in: Home and a swipe up stay in it. Releasing it needs an unlock code.
                    Launcher.pin(this, app)
                    finish()
                    Kiosk.focus(applicationContext)
                }, 60, 12)
            }
        }
        add(Brand.button(this, "Cancel") { cancel() }, 56, 12)
        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = cancel()
        })
        setContentView(col)
    }

    /** Back to the app that was in front. */
    private fun cancel() {
        finish()
        Kiosk.focus(applicationContext)
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        super.onPause()
    }

    override fun onDestroy() {
        KioskState.exitPromptOpen = false
        super.onDestroy()
    }
}
