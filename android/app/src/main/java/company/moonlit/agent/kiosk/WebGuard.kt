package company.moonlit.agent.kiosk

import java.net.URI

/** Keeps the fallback WebView on the fallback URL's host (https only). */
object WebGuard {
    /** The lower-case host of an https URL, or null if the URL is not usable as a fallback. */
    fun allowedHost(url: String?): String? {
        val uri = runCatching { URI(url?.trim() ?: return null) }.getOrNull() ?: return null
        if (uri.scheme?.lowercase() != "https" || uri.userInfo != null) return null
        return uri.host?.lowercase()
    }

    /** True when [target] is an https URL on exactly [host]. */
    fun isAllowed(host: String?, target: String): Boolean {
        if (host == null) return false
        return allowedHost(target) == host
    }
}
