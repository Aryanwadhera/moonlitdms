package company.moonlit.agent

import company.moonlit.agent.net.UnauthorizedException
import company.moonlit.agent.setup.EnrollGate
import company.moonlit.agent.sync.AuthRetry
import company.moonlit.agent.sync.AuthRetry.Phase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthRetryTest {
    private val min = 60_000L

    @Test
    fun transient401BacksOffExponentiallyToThirtyMinutesAndKeepsRetryingForever() {
        val a = AuthRetry(baseMs = 15_000)
        val waits = (1..14).map { a.onUnauthorized(revoked = false) }
        assertEquals(listOf(15_000L, 30_000L, 60_000L, 120_000L, 240_000L, 480_000L, 960_000L), waits.take(7))
        assertEquals(30 * min, waits[7])
        assertTrue(waits.drop(7).all { it == 30 * min })
        // Still retrying thousands of attempts later, never giving up and never exceeding the cap.
        repeat(5000) { assertEquals(30 * min, a.onUnauthorized(false)) }
        assertEquals(Phase.TRANSIENT, a.phase)
        assertTrue(a.pollingAllowed)
    }

    @Test
    fun jitterNeverPushesPastTheCap() {
        val a = AuthRetry(jitter = { it * 3 })
        repeat(30) { assertTrue(a.onUnauthorized(false) <= 30 * min) }
    }

    @Test
    fun successResetsTheBackoff() {
        val a = AuthRetry(baseMs = 15_000)
        repeat(6) { a.onUnauthorized(false) }
        a.onSuccess()
        assertEquals(Phase.OK, a.phase)
        assertEquals(15_000L, a.onUnauthorized(false))
    }

    @Test
    fun revokedParksHeartbeatAtSixHoursAndStopsPolling() {
        val a = AuthRetry()
        assertEquals(6 * 60 * min, a.onUnauthorized(revoked = true))
        assertEquals(Phase.REVOKED, a.phase)
        assertFalse(a.pollingAllowed)
        assertEquals(6 * 60 * min, a.onUnauthorized(revoked = true))
    }

    @Test
    fun recoversFromRevokedWhenHeartbeatSucceedsAgain() {
        val a = AuthRetry()
        a.onUnauthorized(true)
        a.onSuccess()
        assertTrue(a.pollingAllowed)
        assertEquals(Phase.OK, a.phase)
    }

    @Test
    fun transientAfterRevokedStartsFreshBackoff() {
        val a = AuthRetry(baseMs = 15_000)
        a.onUnauthorized(true)
        assertEquals(15_000L, a.onUnauthorized(false))
        assertEquals(Phase.TRANSIENT, a.phase)
    }

    @Test
    fun onlyTheAgentRevokedCodeIsRevoked() {
        assertTrue(UnauthorizedException("x", "AGENT_REVOKED").revoked)
        assertFalse(UnauthorizedException("x", "UNAUTHENTICATED").revoked)
        assertFalse(UnauthorizedException("x", null).revoked)
        assertFalse(UnauthorizedException("x", "agent_revoked").revoked)
    }

    // ---- enroll gate ----

    @Test
    fun freshDeviceMayEnroll() {
        assertTrue(EnrollGate.allowed(registered = false, revoked = false, supportSessionActive = false, viaProvisioning = false))
    }

    @Test
    fun registeredDeviceIsNeverReEnrolledByAnOrdinaryScan() {
        assertFalse(EnrollGate.allowed(true, revoked = false, supportSessionActive = false, viaProvisioning = false))
        // Even an active support session or provisioning extras cannot re-enroll a healthy (non-revoked) agent.
        assertFalse(EnrollGate.allowed(true, revoked = false, supportSessionActive = true, viaProvisioning = false))
        assertFalse(EnrollGate.allowed(true, revoked = false, supportSessionActive = false, viaProvisioning = true))
        // Revoked but nobody authenticated: still refused.
        assertFalse(EnrollGate.allowed(true, revoked = true, supportSessionActive = false, viaProvisioning = false))
    }

    @Test
    fun revokedDeviceMayReEnrollViaSupportPinOrProvisioning() {
        assertTrue(EnrollGate.allowed(true, revoked = true, supportSessionActive = true, viaProvisioning = false))
        assertTrue(EnrollGate.allowed(true, revoked = true, supportSessionActive = false, viaProvisioning = true))
    }
}
