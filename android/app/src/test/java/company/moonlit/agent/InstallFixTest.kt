package company.moonlit.agent

import company.moonlit.agent.commands.InstallFailure
import company.moonlit.agent.commands.InstallState
import company.moonlit.agent.commands.InstallTelemetry
import company.moonlit.agent.commands.SelfUpdateAck
import company.moonlit.agent.commands.rethrowIfScopeCancelled
import company.moonlit.agent.policy.LockTaskAllowlist
import company.moonlit.agent.telemetry.AppsReport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class InstallTimeoutTest {
    @Test
    fun aTimeoutIsACancellationExceptionButNotAScopeCancellation() = runBlocking {
        var caught: CancellationException? = null
        try {
            withTimeout(10) { delay(10_000) }
        } catch (e: CancellationException) {
            caught = e
        }
        assertTrue(caught is TimeoutCancellationException)
        // The scope is alive, so this must NOT rethrow: a timeout is an ordinary failure.
        caught!!.rethrowIfScopeCancelled()
    }

    @Test
    fun withTimeoutOrNullReturnsNullInsteadOfThrowing() = runBlocking {
        assertNull(withTimeoutOrNull(10) { delay(10_000) })
    }

    @Test
    fun aRealScopeCancellationStillPropagates() = runBlocking {
        var propagated = false
        val job = launch {
            try {
                delay(10_000)
            } catch (e: CancellationException) {
                try {
                    e.rethrowIfScopeCancelled()
                } catch (x: CancellationException) {
                    propagated = true
                    throw x
                }
            }
        }
        delay(20)
        job.cancel()
        job.join()
        assertTrue(propagated)
    }

    @Test
    fun installFailureCarriesItsCode() {
        val f = InstallFailure("install_timeout", "install timed out after 10 min")
        assertEquals("install_timeout", f.code)
    }
}

class InstallTelemetryTest {
    private var now = 1_000L
    private val t = InstallTelemetry { now }

    @Test
    fun reportsWhilePendingAndOnceAfterItEnds() {
        t.begin("co.passportos.counter", 2)
        val d = t.forHeartbeat()!!
        assertEquals(InstallState.DOWNLOADING, d.state)
        assertEquals(2L, d.versionCode)
        t.markSent(d)
        assertNotNull(t.forHeartbeat()) // still pending: every heartbeat
        now = 2_000
        t.update(InstallState.INSTALLING)
        assertEquals(2_000L, t.forHeartbeat()!!.at)
        now = 3_000
        t.update(InstallState.FAILED, code = "install_timeout", message = "x".repeat(500))
        val f = t.forHeartbeat()!!
        assertEquals("install_timeout", f.code)
        assertEquals(200, f.message!!.length)
        assertEquals(200, f.toJson().getString("message").length)
        assertFalse(t.pending())
        t.markSent(f)
        assertNull(t.forHeartbeat()) // once after the end
    }

    @Test
    fun aTerminalReportIsRepeatedUntilAHeartbeatActuallyWentOut() {
        t.begin("p.q", null)
        t.update(InstallState.INSTALLED)
        assertNotNull(t.forHeartbeat())
        assertNotNull(t.forHeartbeat())
        t.markSent(t.forHeartbeat())
        assertNull(t.forHeartbeat())
    }

    @Test
    fun atOnlyChangesOnAStateChangeAndTerminalStatesStick() {
        t.begin("p.q", 1)
        now = 2_000
        t.update(InstallState.DOWNLOADING, pct = 10)
        assertEquals(1_000L, t.forHeartbeat()!!.at)
        now = 3_000
        t.update(InstallState.NEEDS_USER_ACTION)
        assertEquals(3_000L, t.forHeartbeat()!!.at)
        assertTrue(t.pending())
        t.update(InstallState.FAILED, code = "c")
        t.update(InstallState.INSTALLED)
        assertEquals(InstallState.FAILED, t.forHeartbeat()!!.state)
        val j = t.forHeartbeat()!!.toJson()
        assertEquals("p.q", j.getString("package"))
        assertEquals("c", j.getString("code"))
    }
}

class LockTaskAllowlistTest {
    private val installed = setOf("com.android.vending", "com.google.android.gms", "com.android.permissioncontroller")

    @Test
    fun addsOnlyInstalledInstallUiPackagesDuringAnInstall() {
        val base = listOf("company.moonlit.agent", "co.passportos.counter")
        assertEquals(base, LockTaskAllowlist.build(base, false) { it in installed })
        assertEquals(
            base + listOf("com.android.vending", "com.google.android.gms", "com.android.permissioncontroller"),
            LockTaskAllowlist.build(base, true) { it in installed },
        )
    }

    @Test
    fun keepsNoDuplicatesAndRestoresExactly() {
        val base = listOf("company.moonlit.agent", "com.android.vending")
        val during = LockTaskAllowlist.build(base, true) { true }
        assertEquals(during.size, during.toSet().size)
        assertEquals(base, LockTaskAllowlist.build(base, false) { true })
        // An empty base (unlocked mode) stays empty when no install runs.
        assertEquals(emptyList<String>(), LockTaskAllowlist.build(emptyList(), false) { true })
    }
}

class SelfUpdateAckTest {
    @Test
    fun doneWhenTheInstalledVersionReachedTheTarget() {
        assertEquals("done", SelfUpdateAck.decide(6, 6).status)
        assertEquals("done", SelfUpdateAck.decide(7, 6).status)
        assertEquals("failed", SelfUpdateAck.decide(5, 6).status)
        assertEquals("failed", SelfUpdateAck.decide(null, 6).status)
        assertNotNull(SelfUpdateAck.decide(5, 6).error)
    }
}

class AppsReportTest {
    @Test
    fun includesTheKioskPackageAndCatalogPackagesOnce() {
        assertEquals(
            listOf("co.a", "co.passportos.counter"),
            AppsReport.packages(setOf("co.a", "co.passportos.counter"), "co.passportos.counter", "co.passportos.counter"),
        )
        assertEquals(listOf("co.k"), AppsReport.packages(emptySet(), "co.k", null))
        assertEquals(emptyList<String>(), AppsReport.packages(emptySet(), null, null))
    }
}
