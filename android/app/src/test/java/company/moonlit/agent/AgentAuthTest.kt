package company.moonlit.agent

import company.moonlit.agent.identity.AgentAuth
import company.moonlit.agent.identity.B64
import company.moonlit.agent.identity.DeviceKey
import company.moonlit.agent.identity.Jose
import company.moonlit.agent.identity.Signer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/** A software P-256 key standing in for the Keystore key. Emits DER like the Keystore does. */
class SoftwareSigner : Signer {
    private val kp = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
    val publicKey get() = kp.public as ECPublicKey

    override fun signDer(data: ByteArray): ByteArray =
        Signature.getInstance("SHA256withECDSA").run { initSign(kp.private); update(data); sign() }

    override fun publicJwk(): JSONObject = DeviceKey.jwkOf(publicKey)
}

class AgentAuthTest {
    private val signer = SoftwareSigner()

    private fun parts(jwt: String): Triple<JSONObject, JSONObject, ByteArray> {
        val p = jwt.split(".")
        assertEquals(3, p.size)
        return Triple(
            JSONObject(String(B64.decode(p[0]))),
            JSONObject(String(B64.decode(p[1]))),
            B64.decode(p[2]),
        )
    }

    @Test
    fun claimsAndHeader() {
        val auth = AgentAuth(signer, nowMs = { 1_700_000_000_500L }, jtiGen = { "jti-1" })
        val body = """{"a":1}""".toByteArray()
        val (h, c, _) = parts(auth.mint("dev_123", body))
        assertEquals("ES256", h.getString("alg"))
        assertEquals("dev_123", c.getString("iss"))
        assertEquals("moonlitdms-agent", c.getString("aud"))
        assertEquals(1_700_000_000L, c.getLong("iat"))
        assertTrue(c.getLong("exp") - c.getLong("iat") <= 60)
        assertEquals("jti-1", c.getString("jti"))
    }

    @Test
    fun bodyHashIsBase64UrlSha256OfRawBody() {
        val auth = AgentAuth(signer)
        val body = "{\"x\":\"é\\n\"}".toByteArray(Charsets.UTF_8)
        val expected = B64.encode(MessageDigest.getInstance("SHA-256").digest(body))
        assertEquals(expected, parts(auth.mint("d", body)).second.getString("bh"))
        assertTrue(!expected.contains("=") && !expected.contains("+") && !expected.contains("/"))
    }

    @Test
    fun emptyBodyHashForGet() {
        // base64url(sha256(""))
        assertEquals(
            "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
            parts(AgentAuth(signer).mint("d", ByteArray(0))).second.getString("bh"),
        )
    }

    @Test
    fun jtiIsUniqueByDefault() {
        val auth = AgentAuth(signer)
        val a = parts(auth.mint("d", ByteArray(0))).second.getString("jti")
        val b = parts(auth.mint("d", ByteArray(0))).second.getString("jti")
        assertTrue(a != b)
    }

    @Test
    fun serverTimeOffsetShiftsIat() {
        val auth = AgentAuth(signer, nowMs = { 1_000_000_000_000L })
        auth.applyServerTime(1_000_000_300_000L) // server is 300 s ahead
        assertEquals(1_000_000_300L, parts(auth.mint("d", ByteArray(0))).second.getLong("iat"))
        // epoch seconds are accepted too
        auth.applyServerTime(1_000_000_100L)
        assertEquals(1_000_000_100L, parts(auth.mint("d", ByteArray(0))).second.getLong("iat"))
    }

    @Test
    fun signatureIs64BytesJoseAndVerifies() {
        val auth = AgentAuth(signer)
        val jwt = auth.mint("d", "hello".toByteArray())
        val segs = jwt.split(".")
        val sig = B64.decode(segs[2])
        assertEquals(64, sig.size)
        val v = Signature.getInstance("SHA256withECDSA").apply {
            initVerify(signer.publicKey)
            update((segs[0] + "." + segs[1]).toByteArray())
        }
        assertTrue(v.verify(Jose.joseToDer(sig)))
    }

    @Test
    fun authorizationHeaderPrefix() {
        assertTrue(AgentAuth(signer).authorization("d", ByteArray(0)).startsWith("Agent ey"))
    }

    @Test
    fun jwkShape() {
        val jwk = signer.publicJwk()
        assertEquals("EC", jwk.getString("kty"))
        assertEquals("P-256", jwk.getString("crv"))
        assertEquals(32, B64.decode(jwk.getString("x")).size)
        assertEquals(32, B64.decode(jwk.getString("y")).size)
    }
}
