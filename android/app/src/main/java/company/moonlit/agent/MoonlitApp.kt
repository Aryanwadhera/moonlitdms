package company.moonlit.agent

import android.app.Application
import android.content.Context
import company.moonlit.agent.admin.Dpm
import company.moonlit.agent.identity.AgentAuth
import company.moonlit.agent.identity.DeviceKey
import company.moonlit.agent.help.HelpSender
import company.moonlit.agent.net.DmsClient
import company.moonlit.agent.net.NetworkMonitor
import company.moonlit.agent.wifi.WifiApplier
import company.moonlit.agent.policy.Policy
import company.moonlit.agent.policy.PolicyApplier
import company.moonlit.agent.util.AgentStore

/** Hand-rolled service locator: one set of long-lived objects per process. */
class AgentGraph(val app: Context) {
    val store = AgentStore(app)
    val key = DeviceKey()
    val auth = AgentAuth(key).also { it.restoreOffset(store.serverOffsetMs) }
    val client = DmsClient(store, auth, key)
    val dpm = Dpm(app)
    val applier = PolicyApplier(app, store)
    val network = NetworkMonitor(app)
    val wifi = WifiApplier(app, store)
    val help = HelpSender(client, store)
    /** One lockdown runner for the whole process, so its runs are serialized whichever trigger starts them (sync, package added, session end). */
    val lockdown by lazy { company.moonlit.agent.policy.AppLockdownRunner(app, store, company.moonlit.agent.commands.AppInstaller(app)) }
    val passportConfig = company.moonlit.agent.policy.PassportConfigApplier(app, store)

    fun policy(): Policy? = store.policyJson?.let { runCatching { Policy.parse(it) }.getOrNull() }

    /** Valid exit codes from the last policy fetch (device PIN plus store codes); empty means the exit is disabled. */
    fun supportCodes(): List<company.moonlit.agent.kiosk.SupportCode> {
        val stored = store.supportCodesJson
        // An update from 1.1.x keeps the legacy single PIN until the next policy fetch.
        if (stored == null) {
            val legacy = runCatching { org.json.JSONObject(store.supportPinJson ?: "") }.getOrNull()
            return company.moonlit.agent.kiosk.SupportCodes.parseStored(company.moonlit.agent.kiosk.SupportCodes.normalizedJson(null, legacy))
        }
        return company.moonlit.agent.kiosk.SupportCodes.parseStored(stored)
    }
}

class MoonlitApp : Application() {
    val graph: AgentGraph by lazy { AgentGraph(this) }
}

val Context.graph: AgentGraph get() = (applicationContext as MoonlitApp).graph
