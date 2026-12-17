package company.moonlit.agent.kiosk

import java.security.MessageDigest

/**
 * Support-PIN verification. The policy carries `adminUnlockPinHash`. Accepted formats:
 *  - `sha256:<64 hex>`            sha256(pin)
 *  - `sha256:<salt>:<64 hex>`     sha256(salt + pin)
 *  - bare 64 hex chars            sha256(pin)
 * Anything else (including argon2 hashes, which this app does not implement) fails closed.
 */
object PinVerifier {
    fun verify(pin: String, stored: String?): Boolean {
        if (stored.isNullOrBlank() || pin.isEmpty()) return false
        val parts = stored.trim().split(":")
        val (salt, hex) = when {
            parts.size == 3 && parts[0].equals("sha256", true) -> parts[1] to parts[2]
            parts.size == 2 && parts[0].equals("sha256", true) -> "" to parts[1]
            parts.size == 1 && parts[0].length == 64 -> "" to parts[0]
            else -> return false
        }
        if (hex.length != 64 || !hex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) return false
        val digest = MessageDigest.getInstance("SHA-256").digest((salt + pin).toByteArray(Charsets.UTF_8))
        val actual = digest.joinToString("") { "%02x".format(it) }
        return MessageDigest.isEqual(actual.toByteArray(), hex.lowercase().toByteArray())
    }
}

/** Detects N taps, each within [gapMs] of the previous one, inside a hidden screen corner. */
class CornerTapDetector(private val required: Int = 7, private val gapMs: Long = 2000) {
    private var count = 0
    private var last = 0L

    /** Returns true once when the required number of taps is reached; the counter then resets. */
    fun onTap(nowMs: Long): Boolean {
        count = if (count > 0 && nowMs - last <= gapMs) count + 1 else 1
        last = nowMs
        if (count >= required) {
            count = 0
            return true
        }
        return false
    }
}
