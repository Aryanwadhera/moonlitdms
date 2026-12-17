package company.moonlit.agent.setup

import android.content.Context
import company.moonlit.agent.graph
import company.moonlit.agent.net.DmsException
import company.moonlit.agent.net.RegisterResult
import company.moonlit.agent.telemetry.Collector
import company.moonlit.agent.telemetry.HardwareInfo

object Enroller {
    /** Registers this device and persists the result. Throws on failure; the token is single use. */
    suspend fun enroll(ctx: Context, dmsUrl: String, enrollToken: String): RegisterResult {
        val g = ctx.graph
        g.dpm.grantSelfPermissions()
        g.key.ensureKey()
        val r = g.client.register(dmsUrl, enrollToken, HardwareInfo.collect(ctx), Collector.AGENT_VERSION)
        val s = g.store
        s.dmsUrl = dmsUrl
        s.agentDeviceId = r.agentDeviceId
        s.assetTag = r.assetTag
        s.pollSeconds = r.pollSeconds
        s.heartbeatSeconds = r.heartbeatSeconds
        s.unmanaged = false
        s.pendingDmsUrl = null
        s.pendingEnrollToken = null
        return r
    }

    /** True when the server definitively rejected the token (retrying cannot help). */
    fun isPermanent(e: Throwable): Boolean = e is DmsException && e.httpCode in 400..499 && e.httpCode != 408 && e.httpCode != 429
}
