package company.moonlit.agent.setup

import org.json.JSONObject

data class EnrollExtras(val dmsUrl: String, val enrollToken: String)

/**
 * Extracts `dmsUrl` and `enrollToken` from an enrollment QR payload. Accepted shapes:
 *  1. Android provisioning JSON whose `android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE` is an object
 *     (or a JSON string) holding the two keys;
 *  2. the bare admin extras object `{ "dmsUrl": ..., "enrollToken": ... }`.
 */
object ProvisioningParser {
    const val EXTRAS_KEY = "android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE"

    fun parse(text: String, allowInsecure: Boolean = false): EnrollExtras? {
        val root = runCatching { JSONObject(text.trim()) }.getOrNull() ?: return null
        val candidates = ArrayList<JSONObject>()
        when (val extras = root.opt(EXTRAS_KEY)) {
            is JSONObject -> candidates.add(extras)
            is String -> runCatching { JSONObject(extras) }.getOrNull()?.let(candidates::add)
        }
        candidates.add(root)
        for (c in candidates) {
            val url = c.optString("dmsUrl").trim()
            val token = c.optString("enrollToken").trim()
            if (url.isNotEmpty() && token.isNotEmpty()) {
                val norm = normalizeUrl(url, allowInsecure) ?: continue
                return EnrollExtras(norm, token)
            }
        }
        return null
    }

    fun normalizeUrl(url: String, allowInsecure: Boolean): String? {
        val u = url.trim().trimEnd('/')
        if (u.startsWith("https://")) return u
        if (allowInsecure && u.startsWith("http://")) return u
        return null
    }
}
