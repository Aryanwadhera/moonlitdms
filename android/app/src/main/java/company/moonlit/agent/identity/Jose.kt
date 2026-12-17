package company.moonlit.agent.identity

import java.security.MessageDigest
import java.util.Base64

/** base64url helpers (no padding), as required by JWS. */
object B64 {
    private val enc = Base64.getUrlEncoder().withoutPadding()
    private val dec = Base64.getUrlDecoder()

    fun encode(bytes: ByteArray): String = enc.encodeToString(bytes)
    fun decode(s: String): ByteArray = dec.decode(s)

    fun sha256(bytes: ByteArray): String = encode(MessageDigest.getInstance("SHA-256").digest(bytes))
}

/** ECDSA signature format conversion between ASN.1 DER (what Keystore emits) and JOSE (r||s, RFC 7515 3.4). */
object Jose {
    /** Convert a DER ECDSA signature to fixed-width r||s. [size] is the curve byte length (32 for P-256). */
    fun derToJose(der: ByteArray, size: Int = 32): ByteArray {
        require(der.size >= 8 && der[0].toInt() == 0x30) { "not a DER sequence" }
        var offset = 2
        val seqLen = der[1].toInt() and 0xff
        if (seqLen and 0x80 != 0) {
            val n = seqLen and 0x7f
            require(n in 1..2) { "bad DER length" }
            offset = 2 + n
        }
        require(der[offset].toInt() == 0x02) { "missing r" }
        val rLen = der[offset + 1].toInt() and 0xff
        val r = der.copyOfRange(offset + 2, offset + 2 + rLen)
        offset += 2 + rLen
        require(der[offset].toInt() == 0x02) { "missing s" }
        val sLen = der[offset + 1].toInt() and 0xff
        val s = der.copyOfRange(offset + 2, offset + 2 + sLen)

        val out = ByteArray(size * 2)
        copyUnsigned(r, out, 0, size)
        copyUnsigned(s, out, size, size)
        return out
    }

    private fun copyUnsigned(src: ByteArray, dst: ByteArray, dstOff: Int, size: Int) {
        var start = 0
        while (start < src.size - 1 && src[start].toInt() == 0) start++
        val len = src.size - start
        require(len <= size) { "integer too large for curve" }
        System.arraycopy(src, start, dst, dstOff + size - len, len)
    }

    /** Inverse of [derToJose]; used by tests and verifiers. */
    fun joseToDer(jose: ByteArray): ByteArray {
        require(jose.size % 2 == 0 && jose.isNotEmpty()) { "bad JOSE signature" }
        val half = jose.size / 2
        val r = derInt(jose.copyOfRange(0, half))
        val s = derInt(jose.copyOfRange(half, jose.size))
        val body = byteArrayOf(0x02, r.size.toByte()) + r + byteArrayOf(0x02, s.size.toByte()) + s
        val header = if (body.size < 128) byteArrayOf(0x30, body.size.toByte())
        else byteArrayOf(0x30, 0x81.toByte(), body.size.toByte())
        return header + body
    }

    private fun derInt(raw: ByteArray): ByteArray {
        var start = 0
        while (start < raw.size - 1 && raw[start].toInt() == 0) start++
        var v = raw.copyOfRange(start, raw.size)
        if (v[0].toInt() and 0x80 != 0) v = byteArrayOf(0) + v
        return v
    }
}
