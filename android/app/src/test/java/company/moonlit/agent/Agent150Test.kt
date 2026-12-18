package company.moonlit.agent

import company.moonlit.agent.kiosk.FullUnlockRestrictions
import company.moonlit.agent.kiosk.HandleGesture
import company.moonlit.agent.kiosk.HomeRoute
import company.moonlit.agent.kiosk.HomeRouter
import company.moonlit.agent.kiosk.Notices
import company.moonlit.agent.kiosk.RecentApps
import company.moonlit.agent.kiosk.Relock
import company.moonlit.agent.kiosk.RelockReason
import company.moonlit.agent.kiosk.SessionLogic
import company.moonlit.agent.kiosk.SessionMode
import company.moonlit.agent.policy.AppLockdown
import company.moonlit.agent.policy.AppsPolicy
import company.moonlit.agent.policy.RestrictionMapper
import company.moonlit.agent.util.AgentStore
import company.moonlit.agent.util.MemoryKv
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FullSessionStateTest {
    private val now = 1_000_000L

    @Test fun modeFollowsTheFlagAndTheTimer() {
        assertEquals(SessionMode.LOCKED, SessionLogic.mode(false, 0, now))
        assertEquals(SessionMode.LOCKED, SessionLogic.mode(false, now - 1, now))
        assertEquals(SessionMode.TIMED, SessionLogic.mode(false, now + 1, now))
        // A full session ignores supportUntil entirely (it has no timer).
        assertEquals(SessionMode.FULL, SessionLogic.mode(true, 0, now))
        assertEquals(SessionMode.FULL, SessionLogic.mode(true, now - 1, now))
        assertTrue(SessionLogic.unlocked(true, 0, now))
        assertFalse(SessionLogic.unlocked(false, 0, now))
    }

    @Test fun onlyTheDevicePinOpensFullUnlock_andOnlyWhenThePolicyHasIt() {
        assertEquals(SessionLogic.Entry.FULL, SessionLogic.entryFor("device", true))
        assertEquals(SessionLogic.Entry.TIMED, SessionLogic.entryFor("device", false))
        // A store unlock code always opens the normal timed session.
        assertEquals(SessionLogic.Entry.TIMED, SessionLogic.entryFor("c0ffee123456", true))
        assertEquals(SessionLogic.Entry.TIMED, SessionLogic.entryFor("c0ffee123456", false))
    }

    @Test fun aFullSessionIsNeverEndedByExpiry() {
        // supportUntil is 0 (or long past): the timed expiry logic would say "end" or "nothing"; a full session just stays.
        assertNull(SessionLogic.reasonToEnd(true, 0, now, "bc:5", "bc:5", true))
        assertNull(SessionLogic.reasonToEnd(true, now - 10 * 3_600_000L, now, "bc:5", "bc:5", true))
    }

    @Test fun aFullSessionEndsOnReboot_onLostPolicyFlag_andWhenTheBootIdIsUnknown() {
        assertEquals(RelockReason.REBOOT, SessionLogic.reasonToEnd(true, 0, now, "bc:5", "bc:6", true))
        assertEquals(RelockReason.REBOOT, SessionLogic.reasonToEnd(true, 0, now, null, "bc:5", true))
        assertEquals(RelockReason.FULL_REVOKED, SessionLogic.reasonToEnd(true, 0, now, "bc:5", "bc:5", false))
    }

    @Test fun aTimedSessionKeepsItsOwnRules() {
        assertNull(SessionLogic.reasonToEnd(false, 0, now, null, "bc:5", false)) // nothing recorded
        assertEquals(RelockReason.TIMEOUT, SessionLogic.reasonToEnd(false, now - 1, now, "bc:5", "bc:5", false))
        assertEquals(RelockReason.REBOOT, SessionLogic.reasonToEnd(false, now + 60_000, now, "bc:5", "bc:6", false))
        assertNull(SessionLogic.reasonToEnd(false, now + 60_000, now, "bc:5", "bc:5", false))
    }

    @Test fun relockEndsEitherKindOfSession() {
        assertTrue(SessionLogic.shouldRelockNow(true, 0))
        assertTrue(SessionLogic.shouldRelockNow(false, now + 1000))
        assertFalse(SessionLogic.shouldRelockNow(false, 0))
        assertEquals(RelockReason.REMOTE_RELOCK, Relock.reasonForCommand("relock"))
        assertNull(Relock.reasonForCommand("support_session"))
        assertEquals("Lock now", Notices.forCommand("relock", "Lock now", null)?.template)
    }

    @Test fun fullTelemetryCarriesFullTrueAndNoTimer() {
        val j = SessionLogic.fullTelemetry(123L, "device", "Device PIN")
        assertEquals(true, j.getBoolean("full"))
        assertEquals("pin", j.getString("by"))
        assertEquals(123L, j.getLong("startedAt"))
        assertEquals(123L, j.getLong("until"))
        assertEquals("device", j.getString("codeId"))
    }

    @Test fun homeShowsTheGridDuringFullUnlock_neverTheKioskOrSetup() {
        fun route(full: Boolean, installed: Boolean = true, force: Boolean = false, supportActive: Boolean = false, lost: Boolean = false) = HomeRouter.decide(
            lost = lost, enrolled = true, kioskInstalled = installed, supportActive = supportActive, forceRelaunch = force,
            panelOpen = false, kioskLaunchedAt = 1, nowMs = 100_000, fullSession = full,
        )
        assertEquals(HomeRoute.FULL, route(true))
        assertEquals(HomeRoute.FULL, route(true, force = true)) // relaunch intents do not redirect to the kiosk
        assertEquals(HomeRoute.FULL, route(true, installed = false))
        assertEquals(HomeRoute.LAUNCH_KIOSK, route(false, force = true))
        assertEquals(HomeRoute.SUPPORT, route(false, supportActive = true))
        assertEquals(HomeRoute.LOST, route(true, lost = true))
    }

    @Test fun storeHoldsTheFullFlagsAndClearsThemOnRelease() {
        val s = AgentStore(MemoryKv())
        assertFalse(s.fullSession)
        assertFalse(s.fullUnlockEnabled)
        assertFalse(s.fullUnlockKnown)
        s.fullUnlockEnabled = false
        assertTrue(s.fullUnlockKnown)
        s.fullUnlockEnabled = true
        s.fullSession = true
        s.recentApps = listOf("a.b", "c.d")
        assertTrue(s.fullSession && s.fullUnlockEnabled)
        assertEquals(listOf("a.b", "c.d"), s.recentApps)
        s.clearAll()
        assertFalse(s.fullSession)
        assertFalse(s.fullUnlockEnabled)
        assertFalse(s.fullUnlockKnown)
        assertEquals(emptyList<String>(), s.recentApps)
    }
}

class FullUnlockRestrictionsTest {
    private val policy = RestrictionMapper.map(
        listOf("no_factory_reset", "no_safe_boot", "no_debugging", "no_usb_file_transfer", "no_install_unknown_sources", "no_modify_accounts", "no_install_apps", "no_add_user"),
    ).valid.toSet()

    @Test fun fullLiftsOnlyAccountsAndInstalls() {
        val eff = FullUnlockRestrictions.effective(policy, full = true)
        assertEquals(setOf("no_modify_accounts", "no_install_apps"), policy - eff)
        assertTrue("no_add_user" in eff)
    }

    @Test fun neverLiftsTheEnrollmentProtections() {
        val eff = FullUnlockRestrictions.effective(policy, full = true)
        for (k in FullUnlockRestrictions.NEVER_CLEARED) assertTrue("$k must stay", k in eff)
        // The two sets cannot overlap, and the debugging policy alias maps to the protected key.
        assertTrue(FullUnlockRestrictions.CLEARED_WHILE_FULL.intersect(FullUnlockRestrictions.NEVER_CLEARED).isEmpty())
        assertTrue("no_debugging_features" in policy)
    }

    @Test fun clearAndRestoreAreSymmetric() {
        // Locked: everything applied. Full starts: exactly the two are cleared.
        val applied = policy
        val clear = FullUnlockRestrictions.toClear(applied, policy, full = true)
        assertEquals(setOf("no_modify_accounts", "no_install_apps"), clear)
        val duringFull = applied - clear
        assertEquals(FullUnlockRestrictions.effective(policy, true), duringFull)
        // Relock: nothing is cleared and exactly the two come back.
        assertEquals(emptySet<String>(), FullUnlockRestrictions.toClear(duringFull, policy, full = false))
        assertEquals(setOf("no_modify_accounts", "no_install_apps"), FullUnlockRestrictions.toRestore(duringFull, policy))
        assertEquals(policy, FullUnlockRestrictions.effective(policy, full = false))
    }

    @Test fun aPolicyWithoutThoseRestrictionsClearsNothing() {
        val p = setOf("no_factory_reset", "no_safe_boot")
        assertEquals(emptySet<String>(), FullUnlockRestrictions.toClear(p, p, full = true))
        assertEquals(p, FullUnlockRestrictions.effective(p, true))
    }
}

class FullUnlockLockdownTest {
    private val own = "company.moonlit.agent"
    private val apps = AppsPolicy("allowlist", emptyList(), removeUnlisted = true)
    private val launchable = listOf(
        AppLockdown.Candidate("com.google.android.youtube", false),
        AppLockdown.Candidate("com.android.chrome", true),
        AppLockdown.Candidate("com.example.fromplay", false),
        AppLockdown.Candidate(own, false),
    )
    private val keep = AppLockdown.keepSet(emptyList(), emptyList(), own, "co.passportos.counter.demo", "com.android.settings", null)

    @Test fun aFullSessionReleasesEverythingAndEnforcesNothing() {
        val previous = setOf("com.google.android.youtube", "com.android.chrome")
        val p = AppLockdown.plan(apps, launchable, keep, previous, { true }, own, fullActive = true)
        assertEquals(previous, p.toUnsuspend)
        assertTrue(p.toSuspend.isEmpty())
        assertTrue(p.toUninstall.isEmpty())
        // Apps that are gone are only dropped from tracking, never unsuspended.
        val gone = AppLockdown.plan(apps, launchable, keep, previous, { it != "com.android.chrome" }, own, fullActive = true)
        assertEquals(setOf("com.google.android.youtube"), gone.toUnsuspend)
        // After it ran nothing is tracked as suspended.
        assertEquals(emptySet<String>(), AppLockdown.trackedAfter(previous, p, emptySet(), emptySet(), emptySet()))
    }

    @Test fun relockSuspendsPlayAppsInsteadOfUninstallingThemWhenFullUnlockIsEnabled() {
        val eff = AppLockdown.effectiveApps(apps, fullUnlockEnabled = true)!!
        assertFalse(eff.removeUnlisted)
        val p = AppLockdown.plan(eff, launchable, keep, emptySet(), { true }, own)
        assertTrue(p.toUninstall.isEmpty())
        assertEquals(setOf("com.google.android.youtube", "com.android.chrome", "com.example.fromplay"), p.toSuspend)
    }

    @Test fun withoutFullUnlockTheOldRemoveUnlistedBehaviourIsUnchanged() {
        val eff = AppLockdown.effectiveApps(apps, fullUnlockEnabled = false)!!
        assertTrue(eff.removeUnlisted)
        val p = AppLockdown.plan(eff, launchable, keep, emptySet(), { true }, own)
        assertEquals(setOf("com.google.android.youtube", "com.example.fromplay"), p.toUninstall)
        assertEquals(setOf("com.android.chrome"), p.toSuspend)
        assertNull(AppLockdown.effectiveApps(null, true))
    }

    @Test fun theUninstallGuard() {
        assertTrue(AppLockdown.uninstallAllowed(removeUnlisted = true, fullUnlockEnabled = false, fullActive = false))
        assertFalse(AppLockdown.uninstallAllowed(true, fullUnlockEnabled = true, fullActive = false))
        assertFalse(AppLockdown.uninstallAllowed(true, fullUnlockEnabled = false, fullActive = true)) // a package added during full (PACKAGE_ADDED)
        assertFalse(AppLockdown.uninstallAllowed(false, false, false))
    }
}

class SwitcherLogicTest {
    @Test fun recentIsNewestFirstWithoutDuplicates() {
        var r = emptyList<String>()
        for (p in listOf("a.a", "b.b", "c.c", "a.a")) r = RecentApps.push(r, p)
        assertEquals(listOf("a.a", "c.c", "b.b"), r)
    }

    @Test fun recentKeepsTheLastEight() {
        var r = emptyList<String>()
        for (i in 1..12) r = RecentApps.push(r, "app.n$i")
        assertEquals(8, r.size)
        assertEquals("app.n12", r.first())
        assertEquals("app.n5", r.last())
        // Launching one that is already in the list moves it up, it does not push another out.
        val again = RecentApps.push(r, "app.n6")
        assertEquals(8, again.size)
        assertEquals("app.n6", again.first())
        assertTrue("app.n5" in again)
    }

    @Test fun theAgentItselfAndBlanksAreNeverRecorded() {
        val own = "company.moonlit.agent"
        assertEquals(listOf("x.y"), RecentApps.push(listOf("x.y"), own, own))
        assertEquals(listOf("x.y"), RecentApps.push(listOf("x.y"), " "))
    }

    @Test fun visibleKeepsOrderAndDropsUnavailableApps() {
        val recent = listOf("a.a", "gone.app", "b.b", "suspended.app", "c.c")
        assertEquals(listOf("a.a", "b.b", "c.c"), RecentApps.visible(recent, setOf("a.a", "b.b", "c.c")))
    }

    @Test fun theHandleReadsTapsSwipesAndDrags() {
        val slop = 8f
        val open = 40f
        assertEquals(HandleGesture.Kind.TAP, HandleGesture.classify(2f, -3f, slop, open, released = true))
        assertEquals(HandleGesture.Kind.NONE, HandleGesture.classify(2f, -3f, slop, open, released = false))
        assertEquals(HandleGesture.Kind.OPEN, HandleGesture.classify(-60f, 10f, slop, open, released = false))
        assertEquals(HandleGesture.Kind.DRAG, HandleGesture.classify(3f, 30f, slop, open, released = false))
        assertEquals(HandleGesture.Kind.DRAG, HandleGesture.classify(-5f, -30f, slop, open, released = true))
        // A swipe away from the screen (to the right) is not an open.
        assertEquals(HandleGesture.Kind.NONE, HandleGesture.classify(60f, 2f, slop, open, released = false))
        assertEquals(0, HandleGesture.clampY(-50, 96, 800))
        assertEquals(704, HandleGesture.clampY(900, 96, 800))
        assertEquals(300, HandleGesture.clampY(300, 96, 800))
    }
}
