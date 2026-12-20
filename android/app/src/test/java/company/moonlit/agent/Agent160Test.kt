package company.moonlit.agent

import company.moonlit.agent.kiosk.AppEntry
import company.moonlit.agent.kiosk.DevicePageLogic
import company.moonlit.agent.kiosk.DrawerLogic
import company.moonlit.agent.kiosk.Health
import company.moonlit.agent.kiosk.HomeRoute
import company.moonlit.agent.kiosk.HomeRouter
import company.moonlit.agent.kiosk.NotificationLockdown
import company.moonlit.agent.kiosk.StockHomeLogic
import company.moonlit.agent.kiosk.TimeAgo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DrawerLogicTest {
    private val own = "company.moonlit.agent"
    private val passport = "co.passportos.counter"
    private val preview = "co.passportos.counter.demo"

    @Test fun moonlitPackagesAreKioskCatalogAndAllow_withoutAgentSettingsPlayOrKeyboard() {
        val m = DrawerLogic.moonlitPackages(
            kiosk = passport,
            catalog = listOf(own, passport, preview),
            allow = listOf("com.android.settings", "com.android.vending", "com.example.allowed", " "),
            own = own,
            exclude = listOf("com.google.android.inputmethod.latin"),
        )
        assertEquals(setOf(passport, preview, "com.example.allowed"), m)
    }

    @Test fun keyboardIsExcluded() {
        val m = DrawerLogic.moonlitPackages(null, listOf("kb"), emptyList(), own, exclude = listOf("kb"))
        assertTrue(m.isEmpty())
    }

    @Test fun selectPutsTheKioskFirstThenByLabel_andHidesSuspendedAndNonMoonlit() {
        val entries = listOf(
            AppEntry("z.app", "Alpha"),
            AppEntry(preview, "Passport Preview"),
            AppEntry(passport, "Passport OS"),
            AppEntry("com.youtube", "YouTube"),
            AppEntry("b.app", ""),
            AppEntry("s.app", "Suspended"),
        )
        val moonlit = setOf("z.app", preview, passport, "b.app", "s.app")
        val out = DrawerLogic.select(entries, moonlit, passport, isSuspended = { it == "s.app" })
        assertEquals(listOf(passport, "z.app", "b.app", preview), out.map { it.pkg })
        assertEquals("b.app", out[2].label) // a blank label shows the package
    }

    @Test fun pinnedOnlyWhileInstalledAndStillMoonlit() {
        val m = setOf(passport, preview)
        assertEquals(passport, DrawerLogic.effectivePinned(passport, m) { true })
        assertNull(DrawerLogic.effectivePinned(passport, m) { false })
        assertNull(DrawerLogic.effectivePinned("com.youtube", m) { true })
        assertNull(DrawerLogic.effectivePinned(null, m) { true })
        assertNull(DrawerLogic.effectivePinned("", m) { true })
    }

    @Test fun columnsStayBetweenOneAndFour() {
        assertEquals(1, DrawerLogic.columns(0))
        assertEquals(2, DrawerLogic.columns(2))
        assertEquals(4, DrawerLogic.columns(9))
    }
}

class DrawerRoutingTest {
    private val now = 1_000_000L

    private fun route(pinned: Boolean, panelOpen: Boolean = false, forceRelaunch: Boolean = false, launchedAt: Long = 0, installed: Boolean = true, support: Boolean = false, full: Boolean = false) =
        HomeRouter.decide(
            lost = false, enrolled = true, kioskInstalled = installed, supportActive = support, forceRelaunch = forceRelaunch,
            panelOpen = panelOpen, kioskLaunchedAt = launchedAt, nowMs = now, fullSession = full, pinned = pinned,
        )

    @Test fun notPinned_homeIsTheDrawer_evenAfterAnAppWasOpened() {
        assertEquals(HomeRoute.DRAWER, route(pinned = false))
        assertEquals(HomeRoute.DRAWER, route(pinned = false, launchedAt = now - 60_000))
        assertEquals(HomeRoute.DRAWER, route(pinned = false, forceRelaunch = true))
    }

    @Test fun notPinned_deviceTileOpensThePage_andRelaunchLeavesIt() {
        assertEquals(HomeRoute.PANEL, route(pinned = false, panelOpen = true))
        assertEquals(HomeRoute.DRAWER, route(pinned = false, panelOpen = true, forceRelaunch = true))
    }

    @Test fun pinned_behavesLikeTheSingleAppKiosk() {
        assertEquals(HomeRoute.LAUNCH_KIOSK, route(pinned = true))
        assertEquals(HomeRoute.LAUNCH_KIOSK, route(pinned = true, forceRelaunch = true))
        assertEquals(HomeRoute.PANEL, route(pinned = true, launchedAt = now - 60_000))
    }

    @Test fun setupSessionsAndFullUnlockStillWin() {
        assertEquals(HomeRoute.SETUP, route(pinned = false, installed = false))
        assertEquals(HomeRoute.SUPPORT, route(pinned = false, support = true))
        assertEquals(HomeRoute.FULL, route(pinned = false, full = true))
    }

    @Test fun defaultIsPinned_soOlderCallersKeepTheOldBehaviour() {
        val r = HomeRouter.decide(lost = false, enrolled = true, kioskInstalled = true, supportActive = false, forceRelaunch = false, panelOpen = false, kioskLaunchedAt = 0, nowMs = now)
        assertEquals(HomeRoute.LAUNCH_KIOSK, r)
    }
}

class StockHomeTest {
    private val own = "company.moonlit.agent"

    @Test fun picksTheSystemLauncher_neverTheAgentFallbackHomeOrSetup() {
        val c = listOf(
            StockHomeLogic.Candidate(own, "HomeActivity", false, 0),
            StockHomeLogic.Candidate("com.android.settings", "FallbackHome", true, -1000),
            StockHomeLogic.Candidate("com.google.android.setupwizard", "Setup", true, 5),
            StockHomeLogic.Candidate("com.thirdparty.launcher", "L", false, 0),
            StockHomeLogic.Candidate("com.android.launcher3", "Launcher", true, 0),
        )
        assertEquals("com.android.launcher3", StockHomeLogic.pick(c, own)?.pkg)
    }

    @Test fun noneWhenOnlyTheAgent() {
        assertNull(StockHomeLogic.pick(listOf(StockHomeLogic.Candidate(own, "H", false, 0)), own))
    }
}

class NotificationLockdownTest {
    @Test fun activeOnlyOnALockedDownTabletWithoutFullUnlock() {
        assertTrue(NotificationLockdown.active(allowlist = true, fullUnlockEnabled = false, fullSession = false))
        assertFalse(NotificationLockdown.active(allowlist = false, fullUnlockEnabled = false, fullSession = false))
        assertFalse(NotificationLockdown.active(allowlist = true, fullUnlockEnabled = true, fullSession = false))
        assertFalse(NotificationLockdown.active(allowlist = true, fullUnlockEnabled = false, fullSession = true))
    }

    @Test fun deniesEverythingOutsideKeepAndProtected() {
        val p = NotificationLockdown.plan(true, setOf("a", "keep", "com.android.systemui", "b"), keep = setOf("keep"), previous = emptySet())
        assertEquals(setOf("a", "b"), p.deny)
        assertTrue(p.restore.isEmpty())
    }

    @Test fun restoresWhatBecameKept_andEverythingWhenInactive() {
        val p = NotificationLockdown.plan(true, setOf("a", "b"), keep = setOf("b"), previous = setOf("a", "b", "gone"))
        assertEquals(setOf("a"), p.deny)
        assertEquals(setOf("b"), p.restore)
        val off = NotificationLockdown.plan(false, setOf("a"), keep = emptySet(), previous = setOf("a", "gone"))
        assertTrue(off.deny.isEmpty())
        assertEquals(setOf("a", "gone"), off.restore)
    }
}

class DevicePageLogicTest {
    private val now = 10_000_000_000L

    @Test fun timeAgo() {
        assertEquals("never", TimeAgo.format(0, now))
        assertEquals("just now", TimeAgo.format(now - 30_000, now))
        assertEquals("2 min ago", TimeAgo.format(now - 120_000, now))
        assertEquals("3 h ago", TimeAgo.format(now - 3 * 3_600_000L, now))
        assertEquals("1 day ago", TimeAgo.format(now - 30 * 3_600_000L, now))
        assertEquals("4 days ago", TimeAgo.format(now - 4 * 86_400_000L, now))
        assertEquals("just now", TimeAgo.format(now + 5_000, now)) // clock skew
    }

    @Test fun moonlitHealth() {
        assertEquals(Health.GOOD, DevicePageLogic.moonlitHealth(now - 60_000, now, revoked = false, enrolled = true))
        assertEquals(Health.WARN, DevicePageLogic.moonlitHealth(now - 3_600_000, now, revoked = false, enrolled = true))
        assertEquals(Health.BAD, DevicePageLogic.moonlitHealth(now - 2 * 86_400_000L, now, revoked = false, enrolled = true))
        assertEquals(Health.BAD, DevicePageLogic.moonlitHealth(now, now, revoked = true, enrolled = true))
        assertEquals(Health.BAD, DevicePageLogic.moonlitHealth(0, now, revoked = false, enrolled = true))
        assertEquals(Health.BAD, DevicePageLogic.moonlitHealth(now, now, revoked = false, enrolled = false))
    }

    @Test fun wifiBars() {
        assertEquals(0, DevicePageLogic.bars(null))
        assertEquals(0, DevicePageLogic.bars(-110))
        assertEquals(4, DevicePageLogic.bars(-40))
        assertEquals(4, DevicePageLogic.bars(-52))
        assertEquals(2, DevicePageLogic.bars(-70))
    }
}

class AssistantBlockTest {
    private val gemini = "com.google.android.apps.bard"
    private val google = "com.google.android.googlequicksearchbox"

    @Test fun hidesInstalledAssistantsNotYetHidden() {
        val installed = setOf(gemini, google)
        assertEquals(listOf(gemini, google), company.moonlit.agent.kiosk.AssistantBlock.toHide({ it in installed }, emptySet(), emptySet()))
        assertEquals(listOf(google), company.moonlit.agent.kiosk.AssistantBlock.toHide({ it in installed }, setOf(gemini), emptySet()))
    }

    @Test fun neverHidesAMoonlitAppOrSomethingMissing() {
        assertTrue(company.moonlit.agent.kiosk.AssistantBlock.toHide({ false }, emptySet(), emptySet()).isEmpty())
        assertEquals(listOf(gemini, "com.google.android.apps.mediahome.launcher"), company.moonlit.agent.kiosk.AssistantBlock.toHide({ true }, emptySet(), setOf(google, "com.google.android.apps.googleassistant")))
    }
}

class NavigationKeepTest {
    @Test fun launcherAndRecentsAreKept_soTheyAreNeverSuspended() {
        val keep = company.moonlit.agent.policy.AppLockdown.keepSet(
            allow = emptyList(), catalog = emptyList(), own = "company.moonlit.agent", kiosk = "co.passportos.counter.demo",
            settings = "com.android.settings", ime = null, navigation = listOf("com.tblenovo.launcher", "com.android.systemui"),
        )
        val plan = company.moonlit.agent.policy.AppLockdown.plan(
            company.moonlit.agent.policy.AppsPolicy("allowlist", emptyList(), false),
            listOf(
                company.moonlit.agent.policy.AppLockdown.Candidate("com.tblenovo.launcher", true),
                company.moonlit.agent.policy.AppLockdown.Candidate("com.google.android.youtube", true),
            ),
            keep, previouslySuspended = setOf("com.tblenovo.launcher"), installed = { true }, ownPackage = "company.moonlit.agent",
        )
        assertEquals(setOf("com.google.android.youtube"), plan.toSuspend)
        // A launcher an older agent suspended is released.
        assertEquals(setOf("com.tblenovo.launcher"), plan.toUnsuspend)
    }
}

class EdgeSwipeTest {
    private val d = 100f

    @Test fun onlyAClearSwipeUpCounts() {
        assertTrue(company.moonlit.agent.kiosk.EdgeSwipe.isSwipeUp(0f, -120f, d))
        assertTrue(company.moonlit.agent.kiosk.EdgeSwipe.isSwipeUp(30f, -100f, d))
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.isSwipeUp(0f, -60f, d)) // too short
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.isSwipeUp(0f, 120f, d)) // down
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.isSwipeUp(200f, -120f, d)) // sideways
    }

    @Test fun swipeOpensTheExitScreenOnlyOverAnAppWhileLocked() {
        assertTrue(company.moonlit.agent.kiosk.EdgeSwipe.shouldOpen(locked = true, agentScreenVisible = false, lost = false))
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.shouldOpen(locked = true, agentScreenVisible = true, lost = false)) // the drawer: nothing
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.shouldOpen(locked = false, agentScreenVisible = false, lost = false))
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.shouldOpen(locked = true, agentScreenVisible = false, lost = true))
    }

    @Test fun backingOutOfAnAppAsksForTheCode_butTheAgentsOwnReturnDoesNot() {
        assertTrue(company.moonlit.agent.kiosk.EdgeSwipe.promptOnHome(locked = true, frontPkg = "co.passportos.counter", promptOpen = false, pinned = false))
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.promptOnHome(locked = true, frontPkg = null, promptOpen = false, pinned = false))
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.promptOnHome(locked = true, frontPkg = "x", promptOpen = true, pinned = false))
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.promptOnHome(locked = false, frontPkg = "x", promptOpen = false, pinned = false))
        assertFalse(company.moonlit.agent.kiosk.EdgeSwipe.promptOnHome(locked = true, frontPkg = "x", promptOpen = false, pinned = true))
    }
}
