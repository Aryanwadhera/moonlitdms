package company.moonlit.agent

import company.moonlit.agent.kiosk.CornerTapDetector
import company.moonlit.agent.kiosk.PinVerifier
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest

class SupportLogicTest {
    private fun sha(s: String) = MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }

    @Test
    fun pinFormats() {
        assertTrue(PinVerifier.verify("1234", "sha256:" + sha("1234")))
        assertTrue(PinVerifier.verify("1234", sha("1234")))
        assertTrue(PinVerifier.verify("1234", "sha256:pepper:" + sha("pepper1234")))
        assertFalse(PinVerifier.verify("1235", "sha256:" + sha("1234")))
        assertFalse(PinVerifier.verify("1234", null))
        assertFalse(PinVerifier.verify("", "sha256:" + sha("")))
        assertFalse(PinVerifier.verify("1234", "\$argon2id\$v=19\$m=65536,t=3,p=4\$abc\$def"))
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
