package company.moonlit.agent.kiosk

import company.moonlit.agent.util.KvStore
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Support PIN verifier delivered by `GET /agent/v1/policy` as `supportPin`:
 * `{ alg: "pbkdf2-sha256", iterations, salt: b64url, hash: b64url(32 bytes) }`.
 * Unknown algorithms, weak iteration counts and malformed fields are refused (the support exit then stays disabled).
 */
class SupportPin private constructor(val iterations: Int, private val salt: ByteArray, private val hash: ByteArray) {

    /** Constant-time comparison of PBKDF2-HMAC-SHA256(pin) with the stored hash. */
    fun verify(pin: String): Boolean {
        if (pin.isEmpty() || pin.length > MAX_PIN_LENGTH) return false
        val derived = pbkdf2Sha256(pin.toByteArray(Charsets.UTF_8), salt, iterations)
        return MessageDigest.isEqual(derived, hash)
    }

    companion object {
        const val ALG = "pbkdf2-sha256"
        const val MIN_ITERATIONS = 100_000
        const val MAX_ITERATIONS = 10_000_000
        const val MAX_PIN_LENGTH = 64

        fun parse(json: String?): SupportPin? =
            if (json.isNullOrBlank()) null else runCatching { parse(JSONObject(json)) }.getOrNull()

        fun parse(o: JSONObject?): SupportPin? {
            if (o == null) return null
            if (o.optString("alg") != ALG) return null
            val iterations = o.optInt("iterations", 0)
            if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) return null
            val salt = b64(o.optString("salt")) ?: return null
            val hash = b64(o.optString("hash")) ?: return null
            if (salt.isEmpty() || hash.size != 32) return null
            return SupportPin(iterations, salt, hash)
        }

        private fun b64(s: String): ByteArray? =
            if (s.isEmpty()) null else runCatching { Base64.getUrlDecoder().decode(s) }.getOrNull()

        /** PBKDF2 (RFC 8018) with HMAC-SHA-256, single 32-byte block. */
        fun pbkdf2Sha256(password: ByteArray, salt: ByteArray, iterations: Int): ByteArray {
            val mac = Mac.getInstance("HmacSHA256")
            require(password.isNotEmpty() && iterations >= 1)
            mac.init(SecretKeySpec(password, "HmacSHA256"))
            mac.update(salt)
            mac.update(byteArrayOf(0, 0, 0, 1))
            var u = mac.doFinal()
            val t = u.copyOf()
            for (i in 1 until iterations) {
                u = mac.doFinal(u)
                for (j in t.indices) t[j] = (t[j].toInt() xor u[j].toInt()).toByte()
            }
            return t
        }
    }
}

/** One exit code of this tablet: the device PIN (id "device") or a store exit code. [label] is shown and reported, never the code. */
/**
 * What a code may do (agent >= 1.7.0). STAFF (the Moonlit staff code and the device PIN) opens the Android OS from the
 * agent's own screens; STORE (a location's exit code) only takes the tablet back to the Moonlit drawer and changes the
 * Store Lock settings.
 */
enum class CodeRole { STAFF, STORE }

data class SupportCode(val id: String, val label: String, val pin: SupportPin, val role: CodeRole = CodeRoles.forId(id, null))

object CodeRoles {
    const val STAFF_ID = "staff"

    /** The server's `role`, else by id: "device" and "staff" are staff, everything else is a store code. */
    fun forId(id: String, role: String?): CodeRole = when (role) {
        "staff" -> CodeRole.STAFF
        "store" -> CodeRole.STORE
        else -> if (id == SupportCodes.DEVICE_ID || id == STAFF_ID) CodeRole.STAFF else CodeRole.STORE
    }

    /** What a code screen is for. */
    enum class Purpose { STAFF, DRAWER, SETTINGS }

    /** STAFF screens take only staff codes; going back to the drawer and the Store Lock settings take any code. */
    fun allowed(purpose: Purpose, role: CodeRole): Boolean = purpose != Purpose.STAFF || role == CodeRole.STAFF

    /** Only the codes a screen accepts (so a store code can never open the Android OS). */
    fun forPurpose(codes: List<SupportCode>, purpose: Purpose): List<SupportCode> = codes.filter { allowed(purpose, it.role) }
}

/**
 * The exit codes from `GET /agent/v1/policy`: `supportPins: [{ id, label, alg, iterations, salt, hash }]`.
 * When `supportPins` is absent the legacy single `supportPin` counts as `{ id: "device", label: "Device PIN" }`.
 * Entries with an unknown alg, weak iterations or malformed fields are dropped.
 */
object SupportCodes {
    const val DEVICE_ID = "device"
    const val DEVICE_LABEL = "Device PIN"
    const val MAX_CODES = 50
    private const val MAX_TEXT = 64

    /** Valid entries, as raw JSON objects (so they can be stored and re-parsed). A present `supportPins` wins over the legacy field. */
    fun validEntries(pins: JSONArray?, legacy: JSONObject?): List<JSONObject> {
        val out = ArrayList<JSONObject>()
        val seen = HashSet<String>()
        fun add(o: JSONObject, defaultId: String?, defaultLabel: String?) {
            if (out.size >= MAX_CODES || SupportPin.parse(o) == null) return
            val id = o.optString("id").ifBlank { defaultId.orEmpty() }.take(MAX_TEXT)
            if (id.isBlank() || !seen.add(id)) return
            val label = o.optString("label").ifBlank { defaultLabel ?: id }.take(MAX_TEXT)
            out.add(JSONObject(o.toString()).put("id", id).put("label", label))
        }
        if (pins != null) {
            for (i in 0 until pins.length()) pins.optJSONObject(i)?.let { add(it, null, null) }
        } else if (legacy != null) {
            add(legacy, DEVICE_ID, DEVICE_LABEL)
        }
        return out
    }

    fun normalizedJson(pins: JSONArray?, legacy: JSONObject?): String = JSONArray(validEntries(pins, legacy)).toString()

    /** Parses what [normalizedJson] stored. */
    fun parseStored(json: String?): List<SupportCode> {
        if (json.isNullOrBlank()) return emptyList()
        return runCatching {
            val a = JSONArray(json)
            validEntries(a, null).mapNotNull { o ->
                SupportPin.parse(o)?.let { SupportCode(o.getString("id"), o.getString("label"), it, CodeRoles.forId(o.getString("id"), o.optString("role").ifBlank { null })) }
            }
        }.getOrDefault(emptyList())
    }

    /** Checks [entered] against EVERY code (no early exit, so timing does not reveal which entry matched). */
    fun match(codes: List<SupportCode>, entered: String): SupportCode? {
        var found: SupportCode? = null
        for (c in codes) if (c.pin.verify(entered) && found == null) found = c
        return found
    }

    const val NO_CODE_MESSAGE = "No unlock code set for this tablet. Ask your Moonlit admin to add a store unlock code in MyMoonlit."
}

/**
 * Persistent escalating lockout for support-PIN attempts. Survives reboots because it lives in [KvStore].
 * After [FREE_ATTEMPTS] failures the wait is 1 minute, then it doubles on every further failure, capped at 24 hours.
 */
class PinLockout(private val kv: KvStore, private val nowMs: () -> Long = { System.currentTimeMillis() }) {
    private var failures: Int
        get() = kv.getString(KEY_FAILURES)?.toIntOrNull() ?: 0
        set(v) = kv.putString(KEY_FAILURES, v.toString())
    private var lockedUntil: Long
        get() = kv.getString(KEY_UNTIL)?.toLongOrNull() ?: 0L
        set(v) = kv.putString(KEY_UNTIL, v.toString())

    /** Milliseconds until another attempt is allowed (0 when allowed now). */
    fun remainingMs(): Long {
        // Clamp so a clock moved backwards can never lock longer than the maximum wait.
        return (lockedUntil - nowMs()).coerceIn(0L, MAX_WAIT_MS)
    }

    fun recordFailure() {
        val n = failures + 1
        failures = minOf(n, 1000)
        if (n >= FREE_ATTEMPTS) lockedUntil = nowMs() + waitForFailure(n)
    }

    fun recordSuccess() {
        failures = 0
        lockedUntil = 0L
    }

    companion object {
        const val FREE_ATTEMPTS = 5
        const val BASE_WAIT_MS = 60_000L
        const val MAX_WAIT_MS = 24 * 3_600_000L
        const val KEY_FAILURES = "pinFailures"
        const val KEY_UNTIL = "pinLockedUntil"

        /** Wait after the n-th consecutive failure (n >= FREE_ATTEMPTS). */
        fun waitForFailure(n: Int): Long {
            if (n < FREE_ATTEMPTS) return 0
            val shift = minOf(n - FREE_ATTEMPTS, 20)
            return minOf(MAX_WAIT_MS, BASE_WAIT_MS shl shift)
        }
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
