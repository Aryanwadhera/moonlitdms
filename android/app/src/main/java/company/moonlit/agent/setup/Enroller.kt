package company.moonlit.agent.setup

import android.content.Context
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.graph
import company.moonlit.agent.kiosk.SupportSession
import company.moonlit.agent.net.DmsException
import company.moonlit.agent.net.RegisterResult
import company.moonlit.agent.telemetry.Collector
import company.moonlit.agent.telemetry.HardwareInfo

/** Enrollment was refused locally (already registered, or the dmsUrl is not on the build-time allowlist). */
class EnrollRefusedException(message: String) : IllegalStateException(message)

object Enroller {
    /**
     * Registers this device and persists the result. Throws on failure; the token is single use.
     * Defense in depth: the gate and the host pin are enforced here as well as in the callers.
     * [viaProvisioning] is true only for the admin extras delivered by the system during provisioning.
     */
    suspend fun enroll(ctx: Context, dmsUrl: String, enrollToken: String, viaProvisioning: Boolean = false): RegisterResult {
        val g = ctx.graph
        val s = g.store
        if (!EnrollGate.allowed(s.isRegistered, s.revoked, SupportSession.isActive(ctx), viaProvisioning)) {
            throw EnrollRefusedException("This device is already registered; re-enroll through provisioning or a factory reset.")
        }
        val pinned = ProvisioningParser.normalizeUrl(dmsUrl, BuildConfig.DEBUG) ?: throw EnrollRefusedException("dmsUrl is not an allowed host")
        g.dpm.grantSelfPermissions()
        g.key.ensureKey()
        val r = g.client.register(pinned, enrollToken, HardwareInfo.collect(ctx), Collector.AGENT_VERSION)
        s.dmsUrl = pinned
        s.agentDeviceId = r.agentDeviceId
        s.assetTag = r.assetTag
        s.moonlitDeviceId = r.deviceId
        s.passportConfigHash = null
        s.deviceName = r.deviceName
        s.pollSeconds = r.pollSeconds
        s.heartbeatSeconds = r.heartbeatSeconds
        s.revoked = false
        s.pendingDmsUrl = null
        s.pendingEnrollToken = null
        return r
    }

    /** True when the server definitively rejected the token (retrying cannot help). */
    fun isPermanent(e: Throwable): Boolean =
        e is EnrollRefusedException || (e is DmsException && e.httpCode in 400..499 && e.httpCode != 408 && e.httpCode != 429)
}
