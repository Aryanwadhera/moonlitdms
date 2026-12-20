package company.moonlit.agent.kiosk

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * Entry points for the kiosk app (Passport OS). UNLOCK opens "Unlock this device" (agent >= 1.7.0): a store code (or a
 * staff code) goes back to the Moonlit drawer. It never opens the Android OS: only the agent's own screens do, with the
 * Moonlit staff code. CONTACT opens the Contact Moonlit form. They take no extras, return nothing and expose nothing
 * sensitive. Exported so Passport can start them inside lock task.
 */
object ExternalEntry {
    const val ACTION_UNLOCK = "company.moonlit.agent.action.UNLOCK"
    const val ACTION_CONTACT = "company.moonlit.agent.action.CONTACT"
}

private fun Activity.route(target: Class<*>, purpose: String? = null) {
    // Lock task on, unless an unlocked session or the demo profile is active.
    val i = Intent(this, target).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    purpose?.let { i.putExtra(PinActivity.EXTRA_PURPOSE, it) }
    runCatching { startActivity(i, Kiosk.startOptions(this)) }
    finish()
}

class ExternalUnlockActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // During an unlocked session there is nothing to lock or leave: just go Home.
        if (SupportSession.isActive(this)) route(HomeActivity::class.java) else route(PinActivity::class.java, PinActivity.PURPOSE_DRAWER)
    }
}

class ExternalContactActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        route(HelpActivity::class.java)
    }
}
