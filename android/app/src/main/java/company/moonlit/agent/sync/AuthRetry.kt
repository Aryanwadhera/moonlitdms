package company.moonlit.agent.sync

/**
 * Pure state machine for authenticated-call failures. A 401 NEVER ends management:
 *  - transient 401 (anything but AGENT_REVOKED): exponential backoff capped at [capMs], retried forever;
 *  - AGENT_REVOKED: the caller keeps enforcing the last applied policy, stops polling commands and retries
 *    the heartbeat every [revokedRetryMs] (6 hours).
 * Only the `release` command or a factory reset removes management.
 */
class AuthRetry(
    private val baseMs: Long = 15_000L,
    private val capMs: Long = 30 * 60_000L,
    private val revokedRetryMs: Long = 6 * 3_600_000L,
    /** Maps the nominal wait to the actual wait (jitter). Identity in tests. */
    private val jitter: (Long) -> Long = { it },
) {
    enum class Phase { OK, TRANSIENT, REVOKED }

    var phase: Phase = Phase.OK
        private set
    private var transientCount = 0

    /** True when command polling must stop. */
    val pollingAllowed: Boolean get() = phase != Phase.REVOKED

    fun onSuccess() {
        phase = Phase.OK
        transientCount = 0
    }

    /** Returns how long to wait before the next attempt. */
    fun onUnauthorized(revoked: Boolean): Long {
        if (revoked) {
            phase = Phase.REVOKED
            transientCount = 0
            return revokedRetryMs
        }
        phase = Phase.TRANSIENT
        val shift = minOf(transientCount, 20)
        transientCount++
        val nominal = minOf(capMs, baseMs shl shift)
        return minOf(capMs, jitter(nominal))
    }
}
