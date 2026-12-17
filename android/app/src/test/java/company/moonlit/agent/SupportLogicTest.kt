package company.moonlit.agent

import company.moonlit.agent.kiosk.CornerTapDetector
import company.moonlit.agent.kiosk.PinLockout
import company.moonlit.agent.kiosk.SupportPin
import company.moonlit.agent.util.MemoryKv
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

class SupportLogicTest {
    private fun b64(b: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(b)

    private fun pinJson(
        pin: String,
        iterations: Int = 100_000,
        alg: String = "pbkdf2-sha256",
        salt: ByteArray = ByteArray(16) { (it * 7).toByte() },
        hashOverride: ByteArray? = null,
    ): JSONObject {
        val hash = hashOverride ?: SupportPin.pbkdf2Sha256(pin.toByteArray(), salt, iterations)
        return JSONObject().put("alg", alg).put("iterations", iterations).put("salt", b64(salt)).put("hash", b64(hash))
    }

    @Test
    fun pbkdf2MatchesRfc7914Vector() {
        val out = SupportPin.pbkdf2Sha256("passwd".toByteArray(), "salt".toByteArray(), 1)
        assertEquals("55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc", out.joinToString("") { "%02x".format(it) })
    }

    @Test
    fun pbkdf2MatchesJcaAtRealIterationCount() {
        val salt = ByteArray(16) { it.toByte() }
        val expected = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
            .generateSecret(PBEKeySpec("482916".toCharArray(), salt, 100_000, 256)).encoded
        assertArrayEquals(expected, SupportPin.pbkdf2Sha256("482916".toByteArray(), salt, 100_000))
    }

    @Test
    fun correctPinVerifiesWrongPinDoesNot() {
        val p = SupportPin.parse(pinJson("482916"))!!
        assertTrue(p.verify("482916"))
        assertFalse(p.verify("482917"))
        assertFalse(p.verify(""))
        assertFalse(p.verify("4829160"))
    }

    @Test
    fun parsesFromStoredJsonString() {
        assertNotNull(SupportPin.parse(pinJson("1234").toString()))
        assertNull(SupportPin.parse(null as String?))
        assertNull(SupportPin.parse("not json"))
        assertNull(SupportPin.parse(null as JSONObject?))
    }

    @Test
    fun refusesUnknownAlgAndWeakIterations() {
        assertNull(SupportPin.parse(pinJson("1234", alg = "sha256")))
        assertNull(SupportPin.parse(pinJson("1234", alg = "argon2id")))
        assertNull(SupportPin.parse(pinJson("1234", alg = "PBKDF2-SHA256")))
        assertNotNull(SupportPin.parse(pinJson("1234", iterations = 100_000)))
        // 99_999 is below the floor; build the JSON by hand so the hash is still well-formed.
        val weak = pinJson("1234").put("iterations", 99_999)
        assertNull(SupportPin.parse(weak))
        assertNull(SupportPin.parse(pinJson("1234").put("iterations", 1)))
        assertNull(SupportPin.parse(pinJson("1234").put("iterations", 2_000_000_000)))
    }

    @Test
    fun refusesMalformedFields() {
        assertNull(SupportPin.parse(pinJson("1234", hashOverride = ByteArray(31))))
        assertNull(SupportPin.parse(pinJson("1234", hashOverride = ByteArray(33))))
        assertNull(SupportPin.parse(pinJson("1234").put("salt", "")))
        assertNull(SupportPin.parse(pinJson("1234").put("salt", "***")))
        assertNull(SupportPin.parse(pinJson("1234").put("hash", "!!")))
        assertNull(SupportPin.parse(JSONObject()))
    }

    @Test
    fun lockoutEscalatesAndDoubles() {
        var now = 1_000_000L
        val kv = MemoryKv()
        val l = PinLockout(kv) { now }
        repeat(4) { l.recordFailure(); assertEquals(0, l.remainingMs()) }
        l.recordFailure() // 5th
        assertEquals(60_000L, l.remainingMs())
        now += 60_000
        assertEquals(0, l.remainingMs())
        l.recordFailure() // 6th
        assertEquals(120_000L, l.remainingMs())
        now += 120_000
        l.recordFailure() // 7th
        assertEquals(240_000L, l.remainingMs())
    }

    @Test
    fun lockoutCapsAtTwentyFourHours() {
        var now = 0L
        val l = PinLockout(MemoryKv()) { now }
        repeat(40) { l.recordFailure(); now += l.remainingMs() }
        l.recordFailure()
        assertEquals(24 * 3_600_000L, l.remainingMs())
        assertEquals(24 * 3_600_000L, PinLockout.waitForFailure(500))
    }

    @Test
    fun lockoutSurvivesRestartAndResetsOnSuccess() {
        var now = 5_000L
        val kv = MemoryKv()
        val first = PinLockout(kv) { now }
        repeat(5) { first.recordFailure() }
        // "reboot": new object, same storage
        val second = PinLockout(kv) { now + 10_000 }
        assertEquals(50_000L, second.remainingMs())
        second.recordSuccess()
        assertEquals(0, second.remainingMs())
        repeat(4) { second.recordFailure() }
        assertEquals(0, second.remainingMs()) // counter restarted from zero
    }

    @Test
    fun clockMovedBackwardsNeverLocksLongerThanTheMaximum() {
        val kv = MemoryKv()
        val l = PinLockout(kv) { 1_000_000_000_000L }
        repeat(5) { l.recordFailure() }
        assertEquals(24 * 3_600_000L, PinLockout(kv) { 0L }.remainingMs())
    }

    @Test
    fun sevenTapsTrigger() {
        val d = CornerTapDetector()
        for (i in 0 until 6) assertFalse(d.onTap(1000L + i * 300))
        assertTrue(d.onTap(1000L + 6 * 300))
        assertFalse(d.onTap(5000)) // counter reset
    }

    @Test
    fun slowTapsDoNotTrigger() {
        val d = CornerTapDetector()
        for (i in 0 until 20) assertFalse(d.onTap(i * 3000L))
    }
}
