package company.moonlit.agent.identity

import org.json.JSONObject
import java.security.SecureRandom

/** Signs with the device key. Production implementation is [DeviceKey]; tests inject a software key. */
interface Signer {
    /** Returns an ASN.1 DER ECDSA (SHA256withECDSA) signature, as the Android Keystore does. */
    fun signDer(data: ByteArray): ByteArray

    /** Public key as a JWK (kty EC, crv P-256, x, y). */
    fun publicJwk(): JSONObject
}

/**
 * Mints `Authorization: Agent <jwt>` per docs/AGENT.md section 4.
 * Claims: iss=agentDeviceId, aud="moonlitdms-agent", iat, exp (<= 60s), jti, bh=b64url(sha256(rawBody)).
 */
class AgentAuth(
    private val signer: Signer,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val jtiGen: () -> String = defaultJti(),
) {
    @Volatile
    var offsetMs: Long = 0
        private set

    /** Apply the server's clock: offset = serverTime - local time. Accepts epoch ms or epoch seconds. */
    fun applyServerTime(serverTime: Long) {
        val ms = if (serverTime < 100_000_000_000L) serverTime * 1000 else serverTime
        offsetMs = ms - nowMs()
    }

    fun restoreOffset(ms: Long) {
        offsetMs = ms
    }

    fun correctedNowSeconds(): Long = (nowMs() + offsetMs) / 1000

    fun mint(agentDeviceId: String, body: ByteArray): String {
        val iat = correctedNowSeconds()
        val header = JSONObject().put("alg", "ES256").put("typ", "JWT")
        val claims = JSONObject()
            .put("iss", agentDeviceId)
            .put("aud", AUDIENCE)
            .put("iat", iat)
            .put("exp", iat + LIFETIME_SECONDS)
            .put("jti", jtiGen())
            .put("bh", B64.sha256(body))
        val signingInput = B64.encode(header.toString().toByteArray()) + "." +
            B64.encode(claims.toString().toByteArray())
        val sig = Jose.derToJose(signer.signDer(signingInput.toByteArray(Charsets.US_ASCII)))
        return signingInput + "." + B64.encode(sig)
    }

    fun authorization(agentDeviceId: String, body: ByteArray): String = "Agent " + mint(agentDeviceId, body)

    companion object {
        const val AUDIENCE = "moonlitdms-agent"
        const val LIFETIME_SECONDS = 60L

        fun defaultJti(): () -> String {
            val rnd = SecureRandom()
            return {
                val b = ByteArray(16)
                rnd.nextBytes(b)
                B64.encode(b)
            }
        }
    }
}
