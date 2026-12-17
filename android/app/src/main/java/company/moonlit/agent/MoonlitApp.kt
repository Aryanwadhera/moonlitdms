package company.moonlit.agent

import android.app.Application
import android.content.Context
import company.moonlit.agent.admin.Dpm
import company.moonlit.agent.identity.AgentAuth
import company.moonlit.agent.identity.DeviceKey
import company.moonlit.agent.net.DmsClient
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

    fun policy(): Policy? = store.policyJson?.let { runCatching { Policy.parse(it) }.getOrNull() }

    /** Valid support PIN verifier from the last policy fetch, or null (support exit disabled). */
    fun supportPin(): company.moonlit.agent.kiosk.SupportPin? = company.moonlit.agent.kiosk.SupportPin.parse(store.supportPinJson)
}

class MoonlitApp : Application() {
    val graph: AgentGraph by lazy { AgentGraph(this) }
}

val Context.graph: AgentGraph get() = (applicationContext as MoonlitApp).graph
