package company.moonlit.agent.setup

/**
 * Decides whether a (re-)enrollment may proceed. A device that already holds an agentDeviceId is never
 * re-enrolled by whoever happens to open the app (that would let anyone with a QR hijack a managed tablet).
 *
 * Allowed:
 *  - nothing registered yet;
 *  - registered but the server answered AGENT_REVOKED, and either the system delivered new provisioning extras
 *    ([viaProvisioning]) or the user came through the support screen with an active, PIN-verified session.
 */
object EnrollGate {
    fun allowed(registered: Boolean, revoked: Boolean, supportSessionActive: Boolean, viaProvisioning: Boolean): Boolean {
        if (!registered) return true
        return revoked && (viaProvisioning || supportSessionActive)
    }
}
