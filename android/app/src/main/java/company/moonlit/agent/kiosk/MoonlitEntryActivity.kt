package company.moonlit.agent.kiosk

import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity

/**
 * The "Moonlit" icon on the tablet's own home screen (agent >= 1.6.3). While unlocked (full or timed) it offers one big
 * "Lock" that ends the session and goes back to the Moonlit drawer. While locked it simply opens the agent's Home.
 * It never unlocks anything.
 */
class MoonlitEntryActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!SupportSession.isActive(this)) {
            startActivity(HomeActivity.relaunchIntent(this))
            finish()
            return
        }
        val col = Brand.page(this).apply { gravity = Gravity.CENTER }
        col.addView(Brand.dot(this, 48))
        col.addView(Brand.text(this, "Moonlit", 30f, face = Brand.SANS_LIGHT))
        col.addView(
            Brand.text(this, if (SupportSession.isFull(this)) "This tablet is fully unlocked." else "This tablet is unlocked.", 17f, Brand.MUTED),
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(this@MoonlitEntryActivity, 8) },
        )
        col.addView(
            Brand.button(this, "Lock and go to the drawer", primary = true) {
                SupportSession.end(this) // relocks and brings the drawer to the front
                finish()
            },
            LinearLayout.LayoutParams(Brand.dp(this, 420), Brand.dp(this, 72)).apply { topMargin = Brand.dp(this@MoonlitEntryActivity, 32) },
        )
        col.addView(
            Brand.button(this, "Stay unlocked") { finish() },
            LinearLayout.LayoutParams(Brand.dp(this, 420), Brand.dp(this, 56)).apply { topMargin = Brand.dp(this@MoonlitEntryActivity, 12) },
        )
        setContentView(col)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        recreate()
    }
}
