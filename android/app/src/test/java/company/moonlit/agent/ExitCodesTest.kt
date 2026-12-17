package company.moonlit.agent

import company.moonlit.agent.kiosk.AppEntry
import company.moonlit.agent.kiosk.AppGrid
import company.moonlit.agent.kiosk.PinLockout
import company.moonlit.agent.kiosk.Relock
import company.moonlit.agent.kiosk.RelockReason
import company.moonlit.agent.kiosk.RelockStep
import company.moonlit.agent.kiosk.SupportCodes
import company.moonlit.agent.kiosk.SupportPin
import company.moonlit.agent.kiosk.SupportTiming
import company.moonlit.agent.util.MemoryKv
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import java.util.TimeZone

class SupportCodesTest {
    private fun b64(b: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(b)

    private fun entry(pin: String, id: String?, label: String?, alg: String = "pbkdf2-sha256", iterations: Int = 100_000): JSONObject {
        val salt = ByteArray(16) { (it + pin.length).toByte() }
        val o = JSONObject().put("alg", alg).put("iterations", iterations).put("salt", b64(salt))
            .put("hash", b64(SupportPin.pbkdf2Sha256(pin.toByteArray(), salt, iterations)))
        if (id != null) o.put("id", id)
        if (label != null) o.put("label", label)
        return o
    }

    private fun codes(pins: JSONArray?, legacy: JSONObject? = null) =
        SupportCodes.parseStored(SupportCodes.normalizedJson(pins, legacy))

    @Test
    fun matchesTheRightCodeAmongSeveral() {
        val list = codes(JSONArray().put(entry("111111", "device", "Device PIN")).put(entry("222222", "c1", "Store manager")).put(entry("333333", "c2", "Owner")))
        assertEquals(3, list.size)
        assertEquals("device", SupportCodes.match(list, "111111")!!.id)
        assertEquals("Store manager", SupportCodes.match(list, "222222")!!.label)
        assertEquals("c2", SupportCodes.match(list, "333333")!!.id)
        assertNull(SupportCodes.match(list, "444444"))
        assertNull(SupportCodes.match(list, ""))
    }

    @Test
    fun fallsBackToTheLegacySinglePinWhenSupportPinsIsAbsent() {
        val list = codes(null, entry("482916", null, null))
        assertEquals(1, list.size)
        assertEquals("device", list[0].id)
        assertEquals("Device PIN", list[0].label)
        assertNotNull(SupportCodes.match(list, "482916"))
    }

    @Test
    fun presentSupportPinsWinOverTheLegacyField() {
        val list = codes(JSONArray().put(entry("222222", "c1", "Owner")), entry("482916", null, null))
        assertEquals(listOf("c1"), list.map { it.id })
        assertNull(SupportCodes.match(list, "482916"))
        // present but empty: no codes at all
        assertTrue(codes(JSONArray(), entry("482916", null, null)).isEmpty())
    }

    @Test
    fun refusesUnknownAlgWeakIterationsAndDuplicates() {
        val list = codes(
            JSONArray().put(entry("111111", "a", "A", alg = "sha256")).put(entry("222222", "b", "B", iterations = 99_999))
                .put(entry("333333", "c", "C")).put(entry("444444", "c", "Dup")).put(entry("555555", null, "NoId")),
        )
        assertEquals(listOf("c"), list.map { it.id })
        assertEquals("C", list[0].label)
        assertTrue(codes(null, null).isEmpty())
    }

    @Test
    fun aBlankLabelFallsBackToTheId() {
        assertEquals("c9", codes(JSONArray().put(entry("111111", "c9", " ")))[0].label)
    }

    @Test
    fun oneLockoutIsSharedAcrossAllCodes() {
        var now = 0L
        val lock = PinLockout(MemoryKv()) { now }
        repeat(PinLockout.FREE_ATTEMPTS) { lock.recordFailure() } // wrong codes of any kind count the same
        assertEquals(PinLockout.BASE_WAIT_MS, lock.remainingMs())
    }
}

class UnlockDurationTest {
    private val min = 60_000L

    @Test
    fun staffChoicesAreFifteenMinutesOneHourFourHours() {
        assertEquals(listOf(15, 60, 240), SupportTiming.STAFF_CHOICES_MIN)
        assertEquals(listOf("15 minutes", "1 hour", "4 hours"), SupportTiming.STAFF_CHOICES_MIN.map { SupportTiming.durationLabel(it) })
    }

    @Test
    fun extendAddsTheSameDurationAgain() {
        val now = 1_000_000L
        val until = now + 15 * min
        assertEquals(until + 15 * min, SupportTiming.extendedUntilMs(until, now, 15))
        assertEquals(until + 60 * min, SupportTiming.extendedUntilMs(until, now, 60))
    }

    @Test
    fun extendIsCappedAtFourHoursFromNow() {
        val now = 1_000_000L
        val until = now + 3 * 60 * min
        assertEquals(now + 240 * min, SupportTiming.extendedUntilMs(until, now, 120))
        assertEquals(now + 240 * min, SupportTiming.extendedUntilMs(now + 240 * min, now, 60)) // already at the cap
    }

    @Test
    fun extendNeverShortensASession() {
        val now = 1_000_000L
        val odd = now + 250 * min // cannot normally happen, but must not shrink
        assertEquals(odd, SupportTiming.extendedUntilMs(odd, now, 15))
    }

    @Test
    fun bannerAndTelemetry() {
        val utc = TimeZone.getTimeZone("UTC")
        assertEquals("14:05", SupportTiming.relockClock(14L * 3_600_000 + 5 * min, utc))
        assertEquals("Kiosk unlocked by Owner \u2014 relocks at 14:05", SupportTiming.unlockedText("Owner", 14L * 3_600_000 + 5 * min, utc))
        val j = SupportTiming.telemetry(1, 2, "pin", "c1", "Store manager")
        assertEquals("c1", j.getString("codeId"))
        assertEquals("Store manager", j.getString("codeLabel"))
        val r = SupportTiming.telemetry(1, 2, "remote", null, SupportTiming.REMOTE_LABEL)
        assertFalse(r.has("codeId"))
        assertEquals("MyMoonlit admin", r.getString("codeLabel"))
        assertEquals("1:00:00", SupportTiming.clock(3_600_000))
    }
}

class RelockTest {
    @Test
    fun timeoutAndRebootRelock() {
        assertNull(Relock.reasonForTick(10_000, 5_000, "bc:1", "bc:1"))
        assertEquals(RelockReason.TIMEOUT, Relock.reasonForTick(10_000, 10_000, "bc:1", "bc:1"))
        assertEquals(RelockReason.REBOOT, Relock.reasonForTick(10_000, 5_000, "bc:1", "bc:2"))
        assertNull(Relock.reasonForTick(0, 5_000, "bc:1", "bc:2")) // nothing open
    }

    @Test
    fun onlyRemotePolicyChangeAndLockRelock() {
        assertEquals(RelockReason.REMOTE_POLICY_CHANGE, Relock.reasonForCommand("policy_change"))
        assertEquals(RelockReason.REMOTE_LOCK, Relock.reasonForCommand("lock"))
        assertNull(Relock.reasonForCommand("support_session"))
        assertNull(Relock.reasonForCommand("sync_now"))
        assertNull(Relock.reasonForCommand("reset_unlock_pin"))
    }

    @Test
    fun relockReappliesHomeRestartsLockTaskAndRelaunchesTheKiosk() {
        val s = Relock.steps(RelockReason.LOCK_NOW)
        assertEquals(
            listOf(
                RelockStep.CLEAR_SESSION, RelockStep.REAPPLY_LOCK_TASK_ALLOWLIST, RelockStep.REASSERT_PREFERRED_HOME,
                RelockStep.DISABLE_STATUS_BAR, RelockStep.RESTART_LOCK_TASK, RelockStep.RELAUNCH_KIOSK,
            ),
            s,
        )
        // after a reboot the boot flow launches HOME itself
        assertFalse(RelockStep.RELAUNCH_KIOSK in Relock.steps(RelockReason.REBOOT))
        assertTrue(RelockStep.REASSERT_PREFERRED_HOME in Relock.steps(RelockReason.REBOOT))
    }

    @Test
    fun homePreferenceIsReassertedOnlyOnceLockedAndOnlyByTheOwner() {
        assertTrue(Relock.shouldReassertHome(sessionActive = false, isOwner = true))
        assertFalse(Relock.shouldReassertHome(sessionActive = true, isOwner = true))
        assertFalse(Relock.shouldReassertHome(sessionActive = false, isOwner = false))
    }
}

class AppGridTest {
    @Test
    fun sortsDedupesAndHidesTheAgent() {
        val out = AppGrid.select(
            listOf(
                AppEntry("com.b", "settings"), AppEntry("company.moonlit.agent", "Moonlit Agent"), AppEntry("com.a", "Camera"),
                AppEntry("com.b", "Settings again"), AppEntry("com.c", ""), AppEntry("", "x"),
            ),
            "company.moonlit.agent",
        )
        assertEquals(listOf("com.a", "com.c", "com.b"), out.map { it.pkg })
        assertEquals("com.c", out[1].label)
    }
}
