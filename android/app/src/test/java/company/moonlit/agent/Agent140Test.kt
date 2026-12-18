package company.moonlit.agent

import company.moonlit.agent.help.HelpLogic
import company.moonlit.agent.help.HelpOutcome
import company.moonlit.agent.help.HelpRequest
import company.moonlit.agent.help.HelpSender
import company.moonlit.agent.kiosk.AppEntry
import company.moonlit.agent.kiosk.AppGrid
import company.moonlit.agent.kiosk.BannerGate
import company.moonlit.agent.kiosk.DeviceDetailsFormat
import company.moonlit.agent.kiosk.HomeRoute
import company.moonlit.agent.kiosk.HomeRouter
import company.moonlit.agent.kiosk.LowBattery
import company.moonlit.agent.net.ConnState
import company.moonlit.agent.net.Connectivity
import company.moonlit.agent.net.DmsException
import company.moonlit.agent.net.HelpResult
import company.moonlit.agent.net.RateLimitedException
import company.moonlit.agent.policy.AppLockdown
import company.moonlit.agent.policy.AppsPolicy
import company.moonlit.agent.policy.Policy
import company.moonlit.agent.policy.WallpaperLayout
import company.moonlit.agent.sync.LiveMode
import company.moonlit.agent.sync.LiveState
import company.moonlit.agent.util.AgentStore
import company.moonlit.agent.util.MemoryKv
import company.moonlit.agent.wifi.PushedNetwork
import company.moonlit.agent.wifi.WifiLogic
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class AppLockdownTest {
    private val own = "company.moonlit.agent"
    private val kiosk = "co.passportos.counter"
    private val allowlist = AppsPolicy("allowlist", emptyList(), removeUnlisted = false)
    private val keep = AppLockdown.keepSet(emptyList(), listOf("co.cat.app"), own, kiosk, "com.android.settings", "com.google.keyboard")
    private fun c(pkg: String, system: Boolean = true) = AppLockdown.Candidate(pkg, system)
    private val launchable = listOf(
        c(own), c(kiosk, false), c("co.cat.app", false), c("com.android.settings"), c("com.google.keyboard"),
        c("com.android.vending"), c("com.android.chrome"), c("com.third.party", false),
    )
    private fun plan(apps: AppsPolicy?, prev: Set<String> = emptySet(), l: List<AppLockdown.Candidate> = launchable, installed: (String) -> Boolean = { true }) =
        AppLockdown.plan(apps, l, keep, prev, installed, own)

    @Test fun keepSetHasEverythingProtected() {
        val k = AppLockdown.keepSet(listOf("a.b"), listOf("c.d"), own, kiosk, "com.android.settings", "x.ime")
        assertEquals(setOf("a.b", "c.d", own, kiosk, "com.android.settings", "x.ime"), k)
        assertEquals(setOf(own, "com.android.settings"), AppLockdown.keepSet(emptyList(), emptyList(), own, null, "com.android.settings", null))
    }

    @Test fun allowlistSuspendsEverythingOutsideTheKeepSet_PlayStoreIncluded() {
        val p = plan(allowlist)
        assertEquals(setOf("com.android.vending", "com.android.chrome", "com.third.party"), p.toSuspend)
        assertTrue(p.toUninstall.isEmpty() && p.toUnsuspend.isEmpty())
        for (k in keep) assertFalse(k in p.toSuspend)
    }

    @Test fun policyAllowListKeepsAnAppRunning() {
        val k = AppLockdown.keepSet(listOf("com.android.chrome"), emptyList(), own, kiosk, "com.android.settings", null)
        val p = AppLockdown.plan(allowlist.copy(allow = listOf("com.android.chrome")), launchable, k, emptySet(), { true }, own)
        assertFalse("com.android.chrome" in p.toSuspend)
        assertTrue("com.android.vending" in p.toSuspend)
    }

    @Test fun unsuspendsOnlyWhatWeSuspended() {
        // chrome was suspended by us and is now allowed; "user.suspended" was suspended by someone else and is not tracked.
        val k = AppLockdown.keepSet(listOf("com.android.chrome"), emptyList(), own, kiosk, "com.android.settings", null)
        val p = AppLockdown.plan(allowlist, launchable, k, setOf("com.android.chrome", "com.android.vending"), { true }, own)
        assertEquals(setOf("com.android.chrome"), p.toUnsuspend)
        assertFalse("user.suspended" in p.toUnsuspend)
    }

    @Test fun openModeReleasesOnlyOurs() {
        val p = plan(AppsPolicy("open", emptyList(), false), prev = setOf("com.android.vending", "gone.pkg"), installed = { it != "gone.pkg" })
        assertEquals(setOf("com.android.vending"), p.toUnsuspend)
        assertTrue(p.toSuspend.isEmpty() && p.toUninstall.isEmpty())
        // No apps block at all behaves like open and never touches anything it did not suspend.
        assertEquals(AppLockdown.Plan.NONE, plan(null))
    }

    @Test fun removeUnlistedUninstallsOnlyNonSystemOutsideTheSet() {
        val p = plan(allowlist.copy(removeUnlisted = true))
        assertEquals(setOf("com.third.party"), p.toUninstall)
        // System apps are suspended, not removed; an uninstalled app is not also suspended.
        assertEquals(setOf("com.android.vending", "com.android.chrome"), p.toSuspend)
        for (never in listOf(own, kiosk, "co.cat.app", "com.android.settings", "com.google.keyboard")) assertFalse(never in p.toUninstall)
    }

    @Test fun updatedSystemAppsCountAsSystem() {
        // The runner sets isSystem from FLAG_SYSTEM or FLAG_UPDATED_SYSTEM_APP; here that is simply isSystem = true.
        val p = plan(allowlist.copy(removeUnlisted = true), l = launchable + c("com.updated.system", true))
        assertFalse("com.updated.system" in p.toUninstall)
        assertTrue("com.updated.system" in p.toSuspend)
    }

    @Test fun removeUnlistedDoesNothingInOpenMode() {
        assertTrue(plan(AppsPolicy("open", emptyList(), true)).toUninstall.isEmpty())
    }

    @Test fun emptyLauncherQueryIsNeverActedOn() {
        assertEquals(AppLockdown.Plan.NONE, plan(allowlist.copy(removeUnlisted = true), prev = setOf("x.y"), l = emptyList()))
    }

    @Test fun trackingAfterARun() {
        val p = AppLockdown.Plan(setOf("a", "b"), setOf("c"), setOf("d"))
        val t = AppLockdown.trackedAfter(setOf("c", "e", "d"), p, failedToSuspend = setOf("b"), failedToUnsuspend = emptySet(), uninstalled = setOf("d"))
        assertEquals(setOf("a", "e"), t)
        val t2 = AppLockdown.trackedAfter(setOf("c"), AppLockdown.Plan(emptySet(), setOf("c"), emptySet()), emptySet(), failedToUnsuspend = setOf("c"), uninstalled = emptySet())
        assertEquals(setOf("c"), t2)
    }

    @Test fun agentMustBeInTheKeepSet() {
        try {
            AppLockdown.plan(allowlist, launchable, setOf("only.other"), emptySet(), { true }, own)
            throw AssertionError("expected failure")
        } catch (e: IllegalArgumentException) {
            // good
        }
    }

    @Test fun gridShowsOnlyAllowedNonSuspendedApps() {
        val entries = listOf(AppEntry("a.one", "One"), AppEntry("b.two", "Two"), AppEntry(own, "Agent"), AppEntry("c.three", "Three"))
        assertEquals(listOf("a.one", "c.three"), AppGrid.select(entries, own, isSuspended = { it == "b.two" }).map { it.pkg })
        assertEquals(listOf("c.three"), AppGrid.select(entries, own, allowedOnly = setOf("c.three", "b.two"), isSuspended = { it == "b.two" }).map { it.pkg })
    }
}

class PolicyAppsTest {
    @Test fun parsesAppsAndWallpaper() {
        val p = Policy.parse("""{"kiosk":{"mode":"single_app","package":"co.passportos.counter"},"apps":{"mode":"allowlist","allow":["a.b"," ","c.d"],"removeUnlisted":true},"moonlitWallpaper":true}""")
        assertEquals("allowlist", p.apps?.mode)
        assertEquals(listOf("a.b", "c.d"), p.apps?.allow)
        assertTrue(p.apps!!.removeUnlisted && p.apps!!.isAllowlist)
        assertTrue(p.moonlitWallpaper)
        assertFalse(p.isOpenHome)
    }

    @Test fun oldServerPolicyStillParses() {
        val p = Policy.parse("""{"kiosk":{"mode":"single_app","package":"co.passportos.counter"},"restrictions":[]}""")
        assertNull(p.apps)
        assertFalse(p.moonlitWallpaper)
    }

    @Test fun demoPolicyHasNoKiosk() {
        val p = Policy.parse("""{"apps":{"mode":"open"},"restrictions":["no_factory_reset"]}""")
        assertNull(p.kiosk)
        assertTrue(p.isOpenHome)
        assertFalse(p.apps!!.isAllowlist)
        assertEquals(HomeRoute.OPEN_HOME, route(openHome = true))
    }

    private fun route(openHome: Boolean, supportActive: Boolean = false, kioskInstalled: Boolean = false) = HomeRouter.decide(
        lost = false, enrolled = true, kioskInstalled = kioskInstalled, supportActive = supportActive, forceRelaunch = false,
        panelOpen = false, kioskLaunchedAt = 0, nowMs = 1, openHome = openHome,
    )

    @Test fun routingKeepsStoreBehaviour() {
        assertEquals(HomeRoute.SETUP, route(openHome = false))
        assertEquals(HomeRoute.SUPPORT, route(openHome = false, supportActive = true))
        assertEquals(HomeRoute.LAUNCH_KIOSK, route(openHome = false, kioskInstalled = true))
        assertEquals(HomeRoute.LOST, HomeRouter.decide(true, true, false, false, false, false, 0, 1, openHome = true))
        assertEquals(HomeRoute.NOT_ENROLLED, HomeRouter.decide(false, false, false, false, false, false, 0, 1, openHome = true))
    }
}

class WallpaperLayoutTest {
    @Test fun logoIsFortyPercentOfWidthCentered() {
        val r = WallpaperLayout.logoRect(1000, 600, 400, 200)
        assertEquals(400, r[2])
        assertEquals(200, r[3])
        assertEquals(300, r[0])
        assertEquals(200, r[1])
    }

    @Test fun neverOverflowsHeightAndHandlesBadInput() {
        val r = WallpaperLayout.logoRect(1000, 100, 100, 400)
        assertTrue(r[3] <= 100 && r[2] > 0)
        assertEquals(listOf(0, 0, 0, 0), WallpaperLayout.logoRect(0, 10, 1, 1).toList())
    }

    @Test fun onlyOncePerPolicyVersion() {
        assertTrue(WallpaperLayout.shouldApply(true, -1, 5))
        assertFalse(WallpaperLayout.shouldApply(true, 5, 5))
        assertTrue(WallpaperLayout.shouldApply(true, 5, 6))
        assertFalse(WallpaperLayout.shouldApply(false, -1, 5))
    }
}

class LiveModeTest {
    @Test fun intervalsSwitchWithLiveUntil() {
        val now = 1_000_000L
        assertEquals(2_000L, LiveMode.pollWaitMs(15, now + 1, now))
        assertEquals(15_000L, LiveMode.pollWaitMs(15, now, now))
        assertEquals(15_000L, LiveMode.pollWaitMs(15, 0, now))
        assertEquals(10_000L, LiveMode.heartbeatWaitMs(60, now + 5_000, now))
        assertEquals(60_000L, LiveMode.heartbeatWaitMs(60, now - 1, now))
        // A configured heartbeat faster than 10 s is never slowed down by live mode.
        assertEquals(5_000L, LiveMode.heartbeatWaitMs(5, now + 5_000, now))
    }

    @Test fun liveModePollsEvenWithTheScreenOff() {
        val now = 10L
        assertFalse(LiveMode.shouldPoll(false, 0, now))
        assertTrue(LiveMode.shouldPoll(false, now + 1, now))
        assertTrue(LiveMode.shouldPoll(true, 0, now))
    }

    @Test fun stateTracksResponsesAndWakesOnStart() {
        var started = 0
        LiveState.onStart = { started++ }
        try {
            LiveState.update(null, 100)
            assertEquals(0L, LiveState.liveUntil)
            LiveState.update(500, 100)
            assertEquals(1, started)
            LiveState.update(600, 100) // still live: no second wake
            assertEquals(1, started)
            LiveState.update(null, 100) // absent means not live
            assertFalse(LiveMode.isLive(LiveState.liveUntil, 100))
        } finally {
            LiveState.onStart = null
            LiveState.update(null, 0)
        }
    }
}

class WifiLogicTest {
    private fun arr(s: String) = JSONArray(s)

    @Test fun absentFieldMeansTouchNothing() {
        assertNull(WifiLogic.parse(null))
        assertEquals(emptyList<PushedNetwork>(), WifiLogic.parse(arr("[]")))
    }

    @Test fun parsesAndDropsBadEntries() {
        val l = WifiLogic.parse(
            arr(
                """[{"ssid":"Cafe","security":"wpa2","hidden":false,"password":"hunter2hunter2"},
                    {"ssid":"Guest","security":"open","hidden":true},
                    {"ssid":"Short","security":"wpa2","password":"123"},
                    {"ssid":"","security":"open"},
                    {"ssid":"Odd","security":"wep","password":"12345678"},
                    {"ssid":"Cafe","security":"open"}]""",
            ),
        )!!
        assertEquals(listOf("Cafe", "Guest"), l.map { it.ssid })
        assertTrue(l[1].hidden)
        assertNull(l[1].password)
        assertEquals("wpa2", l[0].security)
    }

    @Test fun passwordNeverAppearsInToString() {
        val n = PushedNetwork("Cafe", "wpa2", false, "supersecretpw")
        assertFalse(n.toString().contains("supersecretpw"))
        assertFalse(WifiLogic.toPanelJson(listOf(n)).contains("supersecretpw"))
    }

    @Test fun planAddsUpdatesOnlyOwnAndRemovesStale() {
        val pushed = listOf(
            PushedNetwork("New", "wpa2", false, "password1"),
            PushedNetwork("Mine", "wpa2", false, "password2"),
            PushedNetwork("Theirs", "wpa2", false, "password3"),
        )
        val plan = WifiLogic.plan(pushed, managed = setOf("Mine", "Old"), configuredSsids = setOf("Mine", "Theirs", "Old"))
        assertEquals(listOf("New"), plan.add.map { it.ssid })
        assertEquals(listOf("Mine"), plan.update.map { it.ssid })
        assertEquals(setOf("Old"), plan.remove)
        assertEquals(setOf("Mine", "New"), plan.managedAfter)
    }

    @Test fun aManagedNetworkForgottenByTheUserIsAddedAgain() {
        val plan = WifiLogic.plan(listOf(PushedNetwork("Mine", "open", false, null)), managed = setOf("Mine"), configuredSsids = emptySet())
        assertEquals(listOf("Mine"), plan.add.map { it.ssid })
    }

    @Test fun capabilitiesMapToSecurity() {
        assertEquals("open", WifiLogic.securityFromCapabilities("[ESS]"))
        assertEquals("wpa2", WifiLogic.securityFromCapabilities("[WPA2-PSK-CCMP][ESS]"))
        assertEquals("wpa3", WifiLogic.securityFromCapabilities("[RSN-SAE-CCMP][ESS]"))
        assertEquals("wpa2", WifiLogic.securityFromCapabilities("[RSN-PSK+SAE-CCMP][ESS]"))
        assertEquals("unsupported", WifiLogic.securityFromCapabilities("[WPA2-EAP-CCMP][ESS]"))
        assertEquals("unsupported", WifiLogic.securityFromCapabilities("[WEP][ESS]"))
    }

    @Test fun panelListsStoreNetworksFirstThenScan() {
        val pushed = listOf(PushedNetwork("Store", "wpa2", false, null))
        val scan = listOf(Triple("Neighbor", "wpa2", -50), Triple("Store", "wpa2", -70), Triple("Weak", "open", -90), Triple("Corp", "unsupported", -40))
        val rows = WifiLogic.panelRows(pushed, scan)
        assertEquals(listOf("Store", "Neighbor", "Weak"), rows.map { it.ssid })
        assertTrue(rows[0].pushed)
        assertEquals(-70, rows[0].rssi)
    }

    @Test fun passwordRules() {
        assertFalse(WifiLogic.validPassword(null))
        assertFalse(WifiLogic.validPassword("1234567"))
        assertTrue(WifiLogic.validPassword("12345678"))
        assertTrue(WifiLogic.validPassword("a".repeat(63)))
        assertFalse(WifiLogic.validPassword("g".repeat(64)))
        assertTrue(WifiLogic.validPassword("ab12".repeat(16)))
        assertEquals("Net", WifiLogic.stripQuotes("\"Net\""))
        assertNull(WifiLogic.stripQuotes("<unknown ssid>"))
    }
}

class ConnectivityTest {
    @Test fun classify() {
        assertEquals(ConnState.OFFLINE, Connectivity.classify(false, false, false, false))
        assertEquals(ConnState.ONLINE, Connectivity.classify(true, true, true, false))
        assertEquals(ConnState.NO_INTERNET, Connectivity.classify(true, true, false, false))
        assertEquals(ConnState.NO_INTERNET, Connectivity.classify(true, true, true, true))
        assertEquals(ConnState.NO_INTERNET, Connectivity.classify(true, false, false, false))
    }

    private val t0 = 100_000L

    @Test fun bannerOnlyAfterTenSeconds() {
        assertEquals(Connectivity.Banner.Hidden, Connectivity.banner(ConnState.OFFLINE, t0, t0 + 10_000, false, 0))
        assertEquals(Connectivity.Banner.Problem(ConnState.OFFLINE), Connectivity.banner(ConnState.OFFLINE, t0, t0 + 10_001, false, 0))
        assertEquals(Connectivity.Banner.Problem(ConnState.NO_INTERNET), Connectivity.banner(ConnState.NO_INTERNET, t0, t0 + 60_000, true, 0))
    }

    @Test fun backOnlineToastLastsThreeSeconds() {
        assertEquals(Connectivity.Banner.BackOnline, Connectivity.banner(ConnState.ONLINE, 0, t0, true, 0))
        assertEquals(Connectivity.Banner.BackOnline, Connectivity.banner(ConnState.ONLINE, 0, t0 + 2_999, false, t0))
        assertEquals(Connectivity.Banner.Hidden, Connectivity.banner(ConnState.ONLINE, 0, t0 + 3_000, false, t0))
        assertEquals(Connectivity.Banner.Hidden, Connectivity.banner(ConnState.ONLINE, 0, t0, false, 0))
    }

    @Test fun wording() {
        assertEquals("No internet", Connectivity.title(ConnState.OFFLINE))
        assertEquals("Wi-Fi connected but no internet", Connectivity.title(ConnState.NO_INTERNET))
        assertTrue(Connectivity.describe(ConnState.NO_INTERNET, "Cafe").contains("Cafe"))
        assertTrue(Connectivity.describe(ConnState.OFFLINE, null).startsWith("Offline"))
        assertEquals("Online (Wi-Fi Cafe)", Connectivity.describe(ConnState.ONLINE, "Cafe"))
    }

    @Test fun lowBatteryOncePerFifteenMinutes() {
        assertTrue(LowBattery.shouldShow(15, false, 0, 1))
        assertFalse(LowBattery.shouldShow(16, false, 0, 1))
        assertFalse(LowBattery.shouldShow(10, true, 0, 1))
        assertFalse(LowBattery.shouldShow(-1, false, 0, 1))
        assertFalse(LowBattery.shouldShow(10, false, 1_000, 1_000 + 14 * 60_000))
        assertTrue(LowBattery.shouldShow(10, false, 1_000, 1_000 + 15 * 60_000))
    }

    @Test fun bannersOnlyOverTheKiosk() {
        assertTrue(BannerGate.allowed(hasKiosk = true, lost = false, unlocked = false, agentScreenVisible = false))
        assertFalse(BannerGate.allowed(false, false, false, false))
        assertFalse(BannerGate.allowed(true, true, false, false))
        assertFalse(BannerGate.allowed(true, false, true, false))
        assertFalse(BannerGate.allowed(true, false, false, true))
    }
}

class HelpTest {
    private class Api(var behavior: () -> Unit = {}) : HelpSender.HelpApi {
        val sent = ArrayList<String>()
        override suspend fun help(category: String, message: String?, contactName: String?, contactPhone: String?): HelpResult {
            behavior()
            sent += category + ":" + message
            return HelpResult("id", 1)
        }
    }

    private fun store() = AgentStore(MemoryKv())
    private fun req(m: String) = HelpLogic.build("app", m, null, null)

    @Test fun buildTrimsCapsAndDefaults() {
        val r = HelpLogic.build("bogus", "  hi  ", " ", "  555 ")
        assertEquals("other", r.category)
        assertEquals("hi", r.message)
        assertNull(r.contactName)
        assertEquals("555", r.contactPhone)
        assertEquals(1000, HelpLogic.build("app", "x".repeat(5000), null, null).message!!.length)
        assertEquals(listOf("device", "app", "network", "other"), HelpLogic.CATEGORIES.map { it.first })
        assertEquals(listOf("Device", "App", "Internet", "Other"), HelpLogic.CATEGORIES.map { it.second })
    }

    @Test fun sentSuccessText() = runBlocking {
        val s = HelpSender(Api(), store())
        assertEquals(HelpOutcome.SENT, s.submit(req("a")))
        assertEquals("Sent. Moonlit has been notified.", HelpLogic.message(HelpOutcome.SENT))
    }

    @Test fun offlineQueuesUpToThreeThenRefuses() = runBlocking {
        val api = Api { throw IOException("no route") }
        val st = store()
        val s = HelpSender(api, st)
        repeat(3) { assertEquals(HelpOutcome.QUEUED, s.submit(req("m$it"))) }
        assertEquals(HelpOutcome.QUEUE_FULL, s.submit(req("m3")))
        assertEquals(3, s.pending)
        // Back online: everything goes out, oldest first, and the queue empties.
        api.behavior = {}
        s.flush()
        assertEquals(listOf("app:m0", "app:m1", "app:m2"), api.sent)
        assertEquals(0, s.pending)
        assertNull(st.helpQueueJson)
    }

    @Test fun rateLimitIsFriendlyAndNotQueued() = runBlocking {
        val api = Api { throw RateLimitedException("slow down") }
        val s = HelpSender(api, store())
        assertEquals(HelpOutcome.RATE_LIMITED, s.submit(req("a")))
        assertEquals(0, s.pending)
        assertFalse(HelpLogic.message(HelpOutcome.RATE_LIMITED).contains("429"))
    }

    @Test fun serverErrorIsNotQueuedAndFlushStopsOnRateLimit() = runBlocking {
        val api = Api { throw DmsException(500, "boom") }
        val s = HelpSender(api, store())
        assertEquals(HelpOutcome.FAILED, s.submit(req("a")))
        assertEquals(0, s.pending)

        val offline = Api { throw IOException("x") }
        val st = store()
        val s2 = HelpSender(offline, st)
        s2.submit(req("one")); s2.submit(req("two"))
        offline.behavior = { throw RateLimitedException("limit") }
        s2.flush()
        assertEquals(2, s2.pending)
        // A request the server rejects (400) is dropped so it cannot block the queue.
        offline.behavior = { throw DmsException(400, "bad") }
        s2.flush()
        assertEquals(0, s2.pending)
    }

    @Test fun queueRoundTripAndContactLines() {
        val q = listOf(HelpRequest("device", "m", "n", "p"))
        assertEquals(q, HelpLogic.parseQueue(HelpLogic.queueToJson(q)))
        assertNull(HelpLogic.queueToJson(emptyList()))
        assertEquals(emptyList<HelpRequest>(), HelpLogic.parseQueue("not json"))
        assertNull(HelpLogic.enqueue(List(3) { req("x") }, req("y")))
        assertEquals(listOf("Email: a@b.co", "Phone: 555"), HelpLogic.contactLines("a@b.co", "555"))
        assertTrue(HelpLogic.contactLines(null, " ").isEmpty())
    }

    @Test fun clientNameShowsUnderAssignmentOnlyWhenPresent() {
        fun rows(assign: String): Map<String, String> {
            val body = JSONObject("""{"device":{"assetTag":"ML-1"},"assignment":$assign}""")
            return DeviceDetailsFormat.sections(body, 0).first { it.title == "Store & assignment" }.rows.toMap()
        }
        assertEquals("Acme Diner", rows("""{"assigneeName":"Sam","clientName":"Acme Diner"}""")["Client"])
        assertFalse(rows("""{"assigneeName":"Sam"}""").containsKey("Client"))
        assertNotNull(rows("""{"clientName":"X"}""")["Assigned to"])
    }
}
