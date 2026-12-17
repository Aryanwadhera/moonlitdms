package company.moonlit.agent.identity

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import org.json.JSONObject
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * ES256 (P-256) key in the Android Keystore. Non-exportable. StrongBox when the hardware has it,
 * otherwise the TEE. The public half is exported as a JWK for registration.
 */
class DeviceKey(private val alias: String = ALIAS) : Signer {

    private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun exists(): Boolean = keyStore().containsAlias(alias)

    @Synchronized
    fun ensureKey() {
        if (exists()) return
        try {
            generate(strongBox = true)
        } catch (e: StrongBoxUnavailableException) {
            generate(strongBox = false)
        } catch (e: java.security.ProviderException) {
            // Some devices throw a generic ProviderException when StrongBox is missing.
            generate(strongBox = false)
        }
    }

    private fun generate(strongBox: Boolean) {
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .apply { if (strongBox && Build.VERSION.SDK_INT >= 28) setIsStrongBoxBacked(true) }
            .build()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").run {
            initialize(spec)
            generateKeyPair()
        }
    }

    fun delete() {
        runCatching { keyStore().deleteEntry(alias) }
    }

    override fun signDer(data: ByteArray): ByteArray {
        ensureKey()
        val key = keyStore().getKey(alias, null) as PrivateKey
        return Signature.getInstance("SHA256withECDSA").run {
            initSign(key)
            update(data)
            sign()
        }
    }

    override fun publicJwk(): JSONObject {
        ensureKey()
        val pub = keyStore().getCertificate(alias).publicKey as ECPublicKey
        return jwkOf(pub)
    }

    companion object {
        const val ALIAS = "moonlit-agent-device-key"

        fun jwkOf(pub: ECPublicKey): JSONObject {
            val x = unsigned32(pub.w.affineX.toByteArray())
            val y = unsigned32(pub.w.affineY.toByteArray())
            return JSONObject()
                .put("kty", "EC")
                .put("crv", "P-256")
                .put("x", B64.encode(x))
                .put("y", B64.encode(y))
                .put("alg", "ES256")
                .put("use", "sig")
        }

        /** BigInteger.toByteArray may add a sign byte or drop leading zeros; normalise to 32 bytes. */
        fun unsigned32(raw: ByteArray): ByteArray {
            var start = 0
            while (start < raw.size - 1 && raw[start].toInt() == 0) start++
            val v = raw.copyOfRange(start, raw.size)
            require(v.size <= 32) { "coordinate too large" }
            return ByteArray(32 - v.size) + v
        }
    }
}
