package company.moonlit.agent

import company.moonlit.agent.identity.Jose
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class JoseTest {
    private fun hex(s: String) = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

    @Test
    fun derWithSignPaddingBytes() {
        // r and s both have the high bit set, so DER prefixes a 0x00 (33-byte integers).
        val r = "ff" + "11".repeat(31)
        val s = "80" + "22".repeat(31)
        val der = hex("3044" + "0221" + "00" + r + "0221" + "00" + s)
        val jose = Jose.derToJose(der)
        assertEquals(64, jose.size)
        assertArrayEquals(hex(r + s), jose)
    }

    @Test
    fun derWithShortIntegersIsLeftPadded() {
        // r is 31 bytes, s is 1 byte.
        val r = "01" + "aa".repeat(30)
        val der = hex("3024" + "021f" + r + "0201" + "05")
        val jose = Jose.derToJose(der)
        assertEquals(64, jose.size)
        assertArrayEquals(hex("00" + r + "00".repeat(31) + "05"), jose)
    }

    @Test
    fun roundTrip() {
        val jose = hex("7f" + "01".repeat(31) + "c0" + "02".repeat(31))
        assertArrayEquals(jose, Jose.derToJose(Jose.joseToDer(jose)))
    }

    @Test
    fun rejectsGarbage() {
        assertThrows(IllegalArgumentException::class.java) { Jose.derToJose(ByteArray(10)) }
    }
}
