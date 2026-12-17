package company.moonlit.agent.admin

import android.app.Activity
import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.Context
import android.content.Intent
import android.os.PersistableBundle
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.setup.ProvisioningParser
import company.moonlit.agent.sync.AgentService
import company.moonlit.agent.util.AgentStore

/**
 * Device admin / device owner receiver. At QR provisioning time the system hands us the admin extras
 * bundle ({ dmsUrl, enrollToken }); we stash them and let [AgentService] perform the actual registration
 * (a receiver cannot do network work safely).
 */
class MoonlitAdminReceiver : DeviceAdminReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        // Android 12+ also sends this; handle it identically to the legacy completion callback.
        if (intent.action == ACTION_PROVISIONING_SUCCESSFUL) handleProvisioned(context, intent)
    }

    override fun onEnabled(context: Context, intent: Intent) {
        Dpm(context).grantSelfPermissions()
    }

    override fun onProfileProvisioningComplete(context: Context, intent: Intent) {
        handleProvisioned(context, intent)
    }

    private fun handleProvisioned(context: Context, intent: Intent) {
        val store = AgentStore(context)
        readExtras(intent)?.let { (url, token) ->
            store.pendingDmsUrl = url
            store.pendingEnrollToken = token
        }
        Dpm(context).grantSelfPermissions()
        AgentService.start(context)
    }

    @Suppress("DEPRECATION")
    private fun readExtras(intent: Intent): Pair<String, String>? {
        val b: PersistableBundle = intent.getParcelableExtra(DevicePolicyManager.EXTRA_PROVISIONING_ADMIN_EXTRAS_BUNDLE)
            ?: return null
        val url = b.getString("dmsUrl") ?: return null
        val token = b.getString("enrollToken") ?: return null
        val norm = ProvisioningParser.normalizeUrl(url, BuildConfig.DEBUG) ?: return null
        return norm to token
    }

    override fun onDisabled(context: Context, intent: Intent) {
        // Device owner was removed (release or ADB). Nothing is enforceable any more; stop acting.
        AgentService.stop(context)
    }

    companion object {
        const val ACTION_PROVISIONING_SUCCESSFUL = "android.app.action.PROVISIONING_SUCCESSFUL"
    }
}

/** Shared by the two Android 10+/12+ provisioning trampolines. Returns RESULT_OK immediately. */
internal fun Activity.finishOk(extra: (Intent) -> Unit = {}) {
    val data = Intent().also(extra)
    setResult(Activity.RESULT_OK, data)
    finish()
}
