package company.moonlit.agent.setup

import company.moonlit.agent.BuildConfig
import org.json.JSONObject
import java.net.URI

data class EnrollExtras(val dmsUrl: String, val enrollToken: String)

/** The build-time allowlist of moonlitdms hosts (`-PmoonlitDmsHosts`, see android/README.md). */
object DmsHosts {
    val configured: Set<String> by lazy { parseList(BuildConfig.DMS_HOSTS) }

    fun parseList(csv: String): Set<String> =
        csv.split(",").map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
}

/**
 * Extracts `dmsUrl` and `enrollToken` from an enrollment QR payload. Accepted shapes:
 *  1. Android provisioning JSON whose `android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE` is an object
 *     (or a JSON string) holding the two keys;
 *  2. the bare admin extras object `{ "dmsUrl": ..., "enrollToken": ... }`.
 *
 * `dmsUrl` is pinned: its host must be in [allowedHosts] (build-time allowlist), whatever the source.
 */
object ProvisioningParser {
    const val EXTRAS_KEY = "android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE"

    fun parse(
        text: String,
        allowInsecure: Boolean = false,
        allowedHosts: Set<String> = DmsHosts.configured,
    ): EnrollExtras? {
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
                val norm = normalizeUrl(url, allowInsecure, allowedHosts) ?: continue
                return EnrollExtras(norm, token)
            }
        }
        return null
    }

    /**
     * Returns `scheme://host[:port]` when the URL is https (http only if [allowInsecure]), has no credentials,
     * path, query or fragment, and its host is in [allowedHosts]. Otherwise null.
     */
    fun normalizeUrl(url: String, allowInsecure: Boolean, allowedHosts: Set<String> = DmsHosts.configured): String? {
        val u = url.trim().trimEnd('/')
        val uri = runCatching { URI(u) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https" && !(allowInsecure && scheme == "http")) return null
        val host = uri.host?.lowercase() ?: return null
        if (uri.userInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
        if (!uri.rawPath.isNullOrEmpty()) return null
        if (host !in allowedHosts) return null
        return if (uri.port == -1) "$scheme://$host" else "$scheme://$host:${uri.port}"
    }
}
