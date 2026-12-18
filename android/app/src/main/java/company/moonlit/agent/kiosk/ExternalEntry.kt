package company.moonlit.agent.kiosk

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * Entry points for the kiosk app (Passport OS). They only open screens the tablet already has: the Store Lock unlock-code
 * screen (the one the hidden corner tap opens) and the Contact Moonlit form. They take no extras, return nothing and expose
 * nothing sensitive; the unlock screen still needs a valid code. Exported so Passport can start them inside lock task.
 */
object ExternalEntry {
    const val ACTION_UNLOCK = "company.moonlit.agent.action.UNLOCK"
    const val ACTION_CONTACT = "company.moonlit.agent.action.CONTACT"
}

private fun Activity.route(target: Class<*>) {
    // Same options as the corner tap: lock task on, unless an unlocked session or the demo profile is active.
    runCatching { startActivity(Intent(this, target).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), Kiosk.startOptions(this)) }
    finish()
}

class ExternalUnlockActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        route(PinActivity::class.java)
    }
}

class ExternalContactActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        route(HelpActivity::class.java)
    }
}
