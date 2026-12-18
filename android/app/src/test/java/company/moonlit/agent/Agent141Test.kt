package company.moonlit.agent

import company.moonlit.agent.kiosk.IssueScreenLogic
import company.moonlit.agent.net.Connectivity
import company.moonlit.agent.policy.PassportConfig
import company.moonlit.agent.util.AgentStore
import company.moonlit.agent.util.MemoryKv
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PassportConfigTest {
    @Test fun buildsTheStoreMap() {
        val m = PassportConfig.build("abc123", "MD-0007", "SN-1", hasKiosk = true)!!
        assertEquals(
            mapOf(
                "moonlitDeviceId" to "abc123", "assetTag" to "MD-0007", "serial" to "SN-1", "profile" to "store",
                "deviceUrl" to "https://www.mymoonlit.com/staff/devices/abc123",
            ),
            m,
        )
    }

    @Test fun demoProfileWhenNoKiosk() {
        assertEquals("demo", PassportConfig.build("x", "T", "S", hasKiosk = false)!!["profile"])
    }

    @Test fun nothingToWriteWithoutADeviceId() {
        assertNull(PassportConfig.build(null, "T", "S", true))
        assertNull(PassportConfig.build("  ", "T", "S", true))
    }

    @Test fun missingOptionalValuesBecomeEmptyStrings() {
        val m = PassportConfig.build("x", null, null, true)!!
        assertEquals("", m["assetTag"])
        assertEquals("", m["serial"])
    }

    @Test fun targetsAreBothPassportPackagesPlusADifferentKiosk() {
        assertEquals(listOf("co.passportos.counter", "co.passportos.counter.demo"), PassportConfig.targets("co.passportos.counter"))
        assertEquals(listOf("co.passportos.counter", "co.passportos.counter.demo", "com.other.kiosk"), PassportConfig.targets("com.other.kiosk"))
        assertEquals(PassportConfig.PASSPORT_PACKAGES, PassportConfig.targets(null))
    }

    @Test fun fingerprintChangesWithValuesAndTargetsButNotOrder() {
        val a = PassportConfig.build("x", "T", "S", true)!!
        val t = PassportConfig.targets(null)
        val h = PassportConfig.fingerprint(a, t)
        assertEquals(h, PassportConfig.fingerprint(a.toList().reversed().toMap(), t.reversed()))
        assertNotEquals(h, PassportConfig.fingerprint(PassportConfig.build("x", "T2", "S", true)!!, t))
        assertNotEquals(h, PassportConfig.fingerprint(PassportConfig.build("x", "T", "S", false)!!, t))
        assertNotEquals(h, PassportConfig.fingerprint(a, PassportConfig.targets("com.other.kiosk")))
    }

    @Test fun writesOnlyWhenChangedOrForced() {
        assertTrue(PassportConfig.needsWrite(null, "h", false))
        assertFalse(PassportConfig.needsWrite("h", "h", false))
        assertTrue(PassportConfig.needsWrite("h", "h", true))
        assertTrue(PassportConfig.needsWrite("old", "h", false))
    }

    @Test fun storeKeepsTheIdentityAndClearsItOnReset() {
        val s = AgentStore(MemoryKv())
        s.moonlitDeviceId = "id1"
        s.deviceSerial = "S"
        s.passportConfigHash = "h"
        s.issueShowing = true
        s.issueAt = 5L
        s.clearAll()
        assertNull(s.moonlitDeviceId)
        assertNull(s.deviceSerial)
        assertNull(s.passportConfigHash)
        assertFalse(s.issueShowing)
        assertEquals(0L, s.issueAt)
    }
}

class IssueScreenLogicTest {
    private val down = 1_000_000L

    @Test fun hidesWhileShowingFreshAndPassportInFront() {
        assertTrue(IssueScreenLogic.hideBanner(true, down + 2_000, down, down + 12_000, true))
    }

    @Test fun notHiddenWhenLastValueIsFalse() {
        assertFalse(IssueScreenLogic.hideBanner(false, down + 2_000, down, down + 12_000, true))
    }

    @Test fun staleAfterTenMinutes() {
        val at = down + 1_000
        assertTrue(IssueScreenLogic.hideBanner(true, at, down, at + IssueScreenLogic.MAX_AGE_MS, true))
        assertFalse(IssueScreenLogic.hideBanner(true, at, down, at + IssueScreenLogic.MAX_AGE_MS + 1, true))
    }

    @Test fun notHiddenWhenPassportIsNotInFront() {
        assertFalse(IssueScreenLogic.hideBanner(true, down + 2_000, down, down + 12_000, false))
    }

    @Test fun olderPassportBuildFallbackShowsBanner() {
        // Nothing arrived since the network went down: the banner shows as in 1.4.0.
        assertFalse(IssueScreenLogic.hideBanner(false, 0L, down, down + 12_000, true))
        // A true from before the outage does not hide it either.
        assertFalse(IssueScreenLogic.hideBanner(true, down - 5_000, down, down + 12_000, true))
    }

    @Test fun onlineMeansNothingToHide() {
        assertFalse(IssueScreenLogic.hideBanner(true, down + 2_000, 0L, down + 12_000, true))
    }

    @Test fun clockGoingBackwardsDoesNotHideForever() {
        assertFalse(IssueScreenLogic.hideBanner(true, down + 50_000, down, down + 10_000, true))
    }

    @Test fun acceptRules() {
        assertTrue(IssueScreenLogic.accept(true, passportForeground = true))
        assertFalse(IssueScreenLogic.accept(true, passportForeground = false))
        // A false can only bring the banner back, so it is always taken.
        assertTrue(IssueScreenLogic.accept(false, passportForeground = false))
    }

    @Test fun packages() {
        assertTrue(IssueScreenLogic.isPassport("co.passportos.counter"))
        assertTrue(IssueScreenLogic.isPassport("co.passportos.counter.demo"))
        assertFalse(IssueScreenLogic.isPassport("com.evil.app"))
        assertFalse(IssueScreenLogic.isPassport(null))
    }
}

class NetworkTelemetryTest {
    @Test fun wireStates() {
        assertEquals("online", Connectivity.wireState(true, true, true, false))
        assertEquals("no_internet", Connectivity.wireState(true, true, false, false))
        assertEquals("captive", Connectivity.wireState(true, true, false, true))
        assertEquals("captive", Connectivity.wireState(true, true, true, true))
        assertEquals("offline", Connectivity.wireState(false, false, false, false))
        assertEquals("offline", Connectivity.wireState(false, false, false, true))
    }

    @Test fun weakWifiIsLevelOneOrLessOfFour() {
        assertTrue(Connectivity.weakWifi(-95))
        assertTrue(Connectivity.weakWifi(-78))
        assertFalse(Connectivity.weakWifi(-77))
        assertFalse(Connectivity.weakWifi(-50))
        assertTrue(Connectivity.weakWifi(-120))
        assertFalse(Connectivity.weakWifi(null))
    }
}
