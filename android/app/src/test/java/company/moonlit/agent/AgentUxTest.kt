package company.moonlit.agent

import company.moonlit.agent.commands.Command
import company.moonlit.agent.kiosk.HomeRoute
import company.moonlit.agent.kiosk.HomeRouter
import company.moonlit.agent.kiosk.KioskAction
import company.moonlit.agent.kiosk.KioskApp
import company.moonlit.agent.kiosk.KioskSetup
import company.moonlit.agent.kiosk.KioskUpdate
import company.moonlit.agent.kiosk.NoticeStyle
import company.moonlit.agent.kiosk.Notices
import company.moonlit.agent.kiosk.SetupErrors
import company.moonlit.agent.kiosk.SetupStatus
import company.moonlit.agent.kiosk.SplashLogic
import company.moonlit.agent.kiosk.SupportTiming
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NoticeTest {
    private fun spec(type: String, label: String? = null, by: String? = null, params: JSONObject = JSONObject()) =
        Notices.forCommand(type, label, by, params)

    @Test
    fun syncAndTelemetryStaySilent() {
        assertNull(spec("sync_now"))
        assertNull(spec("refresh_telemetry"))
    }

    @Test
    fun textIsLabelPlusRequester() {
        assertEquals("Restart", spec("ring", "Restart")!!.template)
        assertEquals("Ring — requested by Sam in MyMoonlit", spec("ring", "Ring", "Sam")!!.template)
        assertEquals("Ring", spec("ring", "  ", "  ")!!.template) // fallback label, blank requester ignored
    }

    @Test
    fun rebootIsATenSecondCountdown() {
        val s = spec("reboot", "Restart", "Sam")!!
        assertEquals(10_000, s.durationMs)
        assertTrue(s.countdown)
        assertEquals("Restarting in 10… — requested by Sam in MyMoonlit", s.textAt(10_000))
        assertTrue(s.textAt(9_400).startsWith("Restarting in 10"))
        assertTrue(s.textAt(1).startsWith("Restarting in 1…"))
    }

    @Test
    fun wipeIsAFifteenSecondRedWarning() {
        val s = spec("wipe", "Erase")!!
        assertEquals(15_000, s.durationMs)
        assertEquals(NoticeStyle.WARNING, s.style)
        assertTrue(s.textAt(15_000).startsWith("This tablet will be erased in 15"))
    }

    @Test
    fun installNamesTheAppAndHasAResultNotice() {
        val s = spec("install_app", "Install", null, JSONObject().put("appName", "Passport OS").put("appId", "x"))!!
        assertEquals("Installing Passport OS…", s.template)
        assertEquals("Passport OS updated", Notices.installDone("Passport OS", null).template)
        assertEquals("Passport OS updated — requested by Ana in MyMoonlit", Notices.installDone("Passport OS", "Ana").template)
        assertEquals("Installing co.x.y…", spec("update_app", null, null, JSONObject().put("packageName", "co.x.y"))!!.template)
    }

    @Test
    fun durations() {
        for (t in listOf("ring", "show_message", "locate", "restart_kiosk_app", "clear_app_data", "uninstall_app", "policy_change", "reset_unlock_pin", "support_session", "release")) {
            assertEquals(t, 5_000, spec(t)!!.durationMs)
        }
        assertEquals(2_000, spec("lock")!!.durationMs)
        assertEquals(2_000, spec("start_lost_mode")!!.durationMs)
    }

    @Test
    fun commandParsesLabelAndRequester() {
        val c = Command.parse(JSONObject("""{"id":"a","type":"reboot","label":"Restart","requestedByName":"Sam"}"""))!!
        assertEquals("Restart", c.label)
        assertEquals("Sam", c.requestedByName)
        val old = Command.parse(JSONObject("""{"id":"a","type":"reboot"}"""))!!
        assertNull(old.label)
        assertNull(old.requestedByName)
    }
}

class KioskUpdateTest {
    private fun app(v: Long, pkg: String = "co.passportos.counter") = KioskApp("app1", pkg, v, "1.$v")

    @Test
    fun missingAppInstallsWhenCatalogKnown() {
        assertEquals(KioskAction.INSTALL, KioskUpdate.decide(null, app(5), "co.passportos.counter"))
        assertEquals(KioskAction.WAIT_CATALOG, KioskUpdate.decide(null, null, "co.passportos.counter"))
    }

    @Test
    fun olderUpdatesNewerAndEqualStay() {
        assertEquals(KioskAction.UPDATE, KioskUpdate.decide(4, app(5), "co.passportos.counter"))
        assertEquals(KioskAction.NONE, KioskUpdate.decide(5, app(5), "co.passportos.counter"))
        assertEquals(KioskAction.NONE, KioskUpdate.decide(6, app(5), "co.passportos.counter")) // never downgrade
        assertEquals(KioskAction.NONE, KioskUpdate.decide(4, null, "co.passportos.counter"))
    }

    @Test
    fun targetForAnotherPackageIsIgnored() {
        assertEquals(KioskAction.WAIT_CATALOG, KioskUpdate.decide(null, app(5, "evil.app"), "co.passportos.counter"))
    }

    @Test
    fun refetchWhenMissingOrHeartbeatVersionDiffers() {
        val pkg = "co.passportos.counter"
        assertTrue(KioskUpdate.needsRefetch(null, null, null, pkg))
        assertFalse(KioskUpdate.needsRefetch(5, null, null, pkg))
        assertFalse(KioskUpdate.needsRefetch(5, 5, app(5), pkg))
        assertTrue(KioskUpdate.needsRefetch(4, 5, app(4), pkg))
        assertTrue(KioskUpdate.needsRefetch(4, 5, null, pkg))
        // server rolled back below what runs and we already know it: no refetch loop
        assertFalse(KioskUpdate.needsRefetch(6, 5, app(5), pkg))
    }

    @Test
    fun kioskAppParsesAndRejectsGarbage() {
        val j = JSONObject("""{"appId":"a","packageName":"co.x.y","versionCode":7,"versionName":"2.0"}""")
        assertEquals(KioskApp("a", "co.x.y", 7, "2.0"), KioskApp.parse(j))
        assertEquals(KioskApp("a", "co.x.y", 7, "2.0"), KioskApp.parse(KioskApp.parse(j)!!.toJson().toString()))
        assertNull(KioskApp.parse(JSONObject("""{"appId":"a","packageName":"co.x.y"}""")))
        assertNull(KioskApp.parse(null as JSONObject?))
    }

    @Test
    fun setupTextAndErrorCodes() {
        assertEquals("Setting up your Moonlit Device", KioskSetup.TITLE)
        assertEquals("Waiting for Passport OS to be approved in MyMoonlit", KioskSetup.describe(SetupStatus.WaitingCatalog, 0))
        assertEquals("Downloading Passport OS… 42%", KioskSetup.describe(SetupStatus.Downloading(42), 0))
        assertEquals("Installing Passport OS…", KioskSetup.describe(SetupStatus.Installing, 0))
        assertEquals("Needs confirmation on this tablet", KioskSetup.describe(SetupStatus.NeedsConfirmation, 0))
        assertEquals("Install failed (NETWORK) \u2014 retrying in 3s", KioskSetup.describe(SetupStatus.Failed("NETWORK", 3_000), 0))
        assertEquals("install_timeout", SetupErrors.code(company.moonlit.agent.commands.InstallFailure("install_timeout", "x")))
        assertEquals("SHA256_MISMATCH", SetupErrors.code(IllegalStateException("sha256 mismatch")))
        assertEquals("INSTALL_4", SetupErrors.code(IllegalStateException("install failed: status 4 INSTALL_FAILED_X")))
        assertEquals("NETWORK", SetupErrors.code(java.io.IOException("boom")))
    }
}

class SupportTimingTest {
    @Test
    fun minutesAreClampedToFiveThroughTwoForty() {
        assertEquals(5, SupportTiming.clampMinutes(1))
        assertEquals(240, SupportTiming.clampMinutes(999))
        assertEquals(30, SupportTiming.clampMinutes(30))
        assertEquals(12, SupportTiming.clampMinutes(12))
        assertNull(SupportTiming.remoteMinutes(0))
        assertNull(SupportTiming.remoteMinutes(-3))
        assertEquals(240, SupportTiming.remoteMinutes(500))
        assertEquals(listOf(15, 60, 240), SupportTiming.STAFF_CHOICES_MIN)
    }

    @Test
    fun timerMath() {
        val until = SupportTiming.untilMs(1_000, 10)
        assertEquals(1_000 + 600_000, until)
        assertTrue(SupportTiming.isActive(until, until - 1))
        assertFalse(SupportTiming.isActive(until, until))
        assertEquals(0, SupportTiming.remainingMs(until, until + 5))
        assertEquals("10:00", SupportTiming.clock(600_000))
        assertEquals("0:01", SupportTiming.clock(1))
    }

    @Test
    fun endsOnTimeoutOrRebootButNotWhenIdle() {
        val until = 10_000L
        assertFalse(SupportTiming.shouldEnd(0, 99_999, "bc:1", "bc:2")) // no session
        assertFalse(SupportTiming.shouldEnd(until, 5_000, "bc:1", "bc:1"))
        assertTrue(SupportTiming.shouldEnd(until, 10_000, "bc:1", "bc:1")) // time up
        assertTrue(SupportTiming.shouldEnd(until, 5_000, "bc:1", "bc:2")) // rebooted
        assertFalse(SupportTiming.shouldEnd(until, 5_000, null, "bc:2")) // unknown start boot: wait for the timer
    }

    @Test
    fun telemetryRecordsStartUntilAndWho() {
        val j = SupportTiming.telemetry(100, 700, "remote")
        assertEquals(100, j.getLong("startedAt"))
        assertEquals(700, j.getLong("until"))
        assertEquals("remote", j.getString("by"))
        assertEquals("pin", SupportTiming.telemetry(1, 2, "anything").getString("by"))
        assertEquals(setOf("startedAt", "until", "by"), j.keys().asSequence().toSet())
    }
}

class PanelAvailabilityTest {
    private fun route(
        lost: Boolean = false, enrolled: Boolean = true, installed: Boolean = true, support: Boolean = false,
        force: Boolean = false, panel: Boolean = false, launchedAt: Long = 1_000, now: Long = 60_000,
    ) = HomeRouter.decide(lost, enrolled, installed, support, force, panel, launchedAt, now)

    @Test
    fun homePressWhileKioskRunsShowsThePanelWithoutAnyPin() {
        // The decision has no PIN input at all: the panel never depends on a staff PIN.
        assertEquals(HomeRoute.PANEL, route())
    }

    @Test
    fun exitKioskNeedsACodeOnlyWhenOneExists() {
        assertTrue(HomeRouter.exitNeedsCode(true))
        assertFalse(HomeRouter.exitNeedsCode(false))
        assertEquals("No unlock code set for this tablet. Ask your Moonlit admin to add a store unlock code in MyMoonlit.", HomeRouter.NO_CODE_MESSAGE)
    }

    @Test
    fun internalRelaunchAndFreshLaunchesGoToTheKiosk() {
        assertEquals(HomeRoute.LAUNCH_KIOSK, route(force = true))
        assertEquals(HomeRoute.LAUNCH_KIOSK, route(launchedAt = 0)) // boot, nothing launched yet
        assertEquals(HomeRoute.LAUNCH_KIOSK, route(launchedAt = 59_000)) // kiosk died right after launch: relaunch
        assertEquals(HomeRoute.PANEL, route(panel = true, launchedAt = 59_999))
    }

    @Test
    fun setupRoutesToTheUnlockedGridWhileUnlockedAndToSetupWhileLocked() {
        // No kiosk app yet: an open unlocked session (code or remote support_session) shows the grid, never Setup.
        assertEquals(HomeRoute.SUPPORT, route(installed = false, support = true))
        assertEquals(HomeRoute.SUPPORT, route(installed = false, support = true, force = true, panel = true))
        // Locked again: back to Setup.
        assertEquals(HomeRoute.SETUP, route(installed = false, support = false))
        assertEquals(HomeRoute.SETUP, route(installed = false, support = false, force = true))
        // Device info from Setup opens the panel; unlocking still wins over it.
        assertEquals(HomeRoute.PANEL, route(installed = false, panel = true))
        assertEquals(HomeRoute.SUPPORT, route(installed = false, panel = true, support = true))
        // Lost and not-enrolled still win over everything.
        assertEquals(HomeRoute.LOST, route(installed = false, support = true, lost = true))
        assertEquals(HomeRoute.NOT_ENROLLED, route(installed = false, support = true, enrolled = false))
    }

    @Test
    fun otherStatesWin() {
        assertEquals(HomeRoute.LOST, route(lost = true))
        assertEquals(HomeRoute.NOT_ENROLLED, route(enrolled = false))
        assertEquals(HomeRoute.SETUP, route(installed = false))
        assertEquals(HomeRoute.SUPPORT, route(support = true))
        assertEquals(HomeRoute.SUPPORT, route(support = true, force = true))
    }
}

class SplashTest {
    @Test
    fun showsOncePerBoot() {
        assertTrue(SplashLogic.shouldShow("bc:7", null))
        assertFalse(SplashLogic.shouldShow("bc:7", "bc:7"))
        assertTrue(SplashLogic.shouldShow("bc:8", "bc:7"))
        assertEquals(2_500, SplashLogic.DURATION_MS)
    }

    @Test
    fun logoFitsWithin40PercentWidthAnd50PercentHeight() {
        // 1200x1200 placeholder on the 2944x1840 tablet: width cap 1177, height cap 920 -> 920 square
        assertEquals(920 to 920, SplashLogic.fit(2944, 1840, 1200, 1200))
        // wide logo limited by width
        val (w, h) = SplashLogic.fit(2944, 1840, 2944, 1840)
        assertEquals(1177, w)
        assertTrue(h <= 920 && Math.abs(h.toDouble() / w - 1840.0 / 2944) < 0.01)
        // small logos are never upscaled
        assertEquals(100 to 50, SplashLogic.fit(2944, 1840, 100, 50))
        // portrait phone
        val (pw, ph) = SplashLogic.fit(1080, 2400, 1200, 1200)
        assertTrue(pw <= 432 && ph <= 1200)
        assertNotNull(SplashLogic.fit(0, 0, 10, 10))
    }
}
