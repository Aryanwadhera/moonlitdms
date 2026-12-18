package company.moonlit.agent.wifi

import org.json.JSONArray
import org.json.JSONObject

/** A store network pushed by the server in `GET /agent/v1/policy`. [password] is used once and never stored by the agent. */
data class PushedNetwork(val ssid: String, val security: String, val hidden: Boolean, val password: String?) {
    // Never print the password, even by accident.
    override fun toString(): String = "PushedNetwork(security=$security, hidden=$hidden)"
}

/** Pure Wi-Fi rules: parsing the pushed list, planning changes and reading scan capabilities. */
object WifiLogic {
    const val OPEN = "open"
    const val WPA2 = "wpa2"
    const val WPA3 = "wpa3"
    const val UNSUPPORTED = "unsupported"

    /** Parses `wifiNetworks`. Null when the field is absent (an old server: touch nothing); a bad entry is dropped. */
    fun parse(arr: JSONArray?): List<PushedNetwork>? {
        if (arr == null) return null
        val out = ArrayList<PushedNetwork>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val ssid = o.optString("ssid")
            if (ssid.isEmpty() || ssid.length > 32) continue
            val sec = o.optString("security", WPA2).lowercase().takeIf { it == OPEN || it == WPA2 || it == WPA3 } ?: continue
            val pw = o.optString("password").ifEmpty { null }
            if (sec != OPEN && !validPassword(pw)) continue
            out += PushedNetwork(ssid, sec, o.optBoolean("hidden", false), if (sec == OPEN) null else pw)
        }
        return out.distinctBy { it.ssid }
    }

    /** WPA passphrase: 8..63 characters, or exactly 64 hex digits. */
    fun validPassword(pw: String?): Boolean {
        if (pw == null) return false
        return pw.length in 8..63 || (pw.length == 64 && pw.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' })
    }

    data class Plan(val add: List<PushedNetwork>, val update: List<PushedNetwork>, val remove: Set<String>, val managedAfter: Set<String>)

    /**
     * add: pushed and not configured. update: pushed, configured and created by this agent (password may have changed).
     * A configured network the agent did not create is left alone. remove: managed but no longer pushed.
     */
    fun plan(pushed: List<PushedNetwork>, managed: Set<String>, configuredSsids: Set<String>): Plan {
        val add = pushed.filter { it.ssid !in configuredSsids }
        val update = pushed.filter { it.ssid in configuredSsids && it.ssid in managed }
        val pushedSsids = pushed.map { it.ssid }.toSet()
        val remove = managed - pushedSsids
        val managedAfter = (managed intersect pushedSsids) + add.map { it.ssid }
        return Plan(add, update, remove, managedAfter)
    }

    /** `ScanResult.capabilities` to open / wpa2 / wpa3 / unsupported (WEP and enterprise are not handled). */
    fun securityFromCapabilities(caps: String): String {
        val c = caps.uppercase()
        return when {
            "EAP" in c -> UNSUPPORTED
            "WEP" in c -> UNSUPPORTED
            "SAE" in c && "PSK" !in c -> WPA3
            "SAE" in c || "PSK" in c || "WPA" in c -> WPA2
            else -> OPEN
        }
    }

    fun stripQuotes(s: String?): String? {
        if (s == null) return null
        val t = if (s.length >= 2 && s.startsWith("\"") && s.endsWith("\"")) s.substring(1, s.length - 1) else s
        return t.takeIf { it.isNotEmpty() && it != "<unknown ssid>" && it != "0x" }
    }

    /** The pushed list for the panel, without passwords. */
    fun toPanelJson(list: List<PushedNetwork>): String {
        val a = JSONArray()
        for (n in list) a.put(JSONObject().put("ssid", n.ssid).put("security", n.security).put("hidden", n.hidden))
        return a.toString()
    }

    fun fromPanelJson(s: String?): List<PushedNetwork> {
        if (s.isNullOrEmpty()) return emptyList()
        val a = runCatching { JSONArray(s) }.getOrNull() ?: return emptyList()
        return (0 until a.length()).mapNotNull { i ->
            a.optJSONObject(i)?.let { o -> PushedNetwork(o.optString("ssid"), o.optString("security", WPA2), o.optBoolean("hidden"), null).takeIf { it.ssid.isNotEmpty() } }
        }
    }

    data class PanelRow(val ssid: String, val security: String, val pushed: Boolean, val rssi: Int?)

    /** Pushed store networks first, then scan results strongest first; no duplicates; unsupported security left out. */
    fun panelRows(pushed: List<PushedNetwork>, scan: List<Triple<String, String, Int>>): List<PanelRow> {
        val rows = ArrayList<PanelRow>()
        val seen = HashSet<String>()
        for (p in pushed) {
            val rssi = scan.filter { it.first == p.ssid }.maxOfOrNull { it.third }
            if (seen.add(p.ssid)) rows += PanelRow(p.ssid, p.security, true, rssi)
        }
        for ((ssid, sec, rssi) in scan.sortedByDescending { it.third }) {
            if (ssid.isEmpty() || sec == UNSUPPORTED || !seen.add(ssid)) continue
            rows += PanelRow(ssid, sec, false, rssi)
        }
        return rows
    }

    /** Signal bars 0..4 from RSSI dBm. */
    fun bars(rssi: Int?): Int = when {
        rssi == null -> 0
        rssi >= -55 -> 4
        rssi >= -65 -> 3
        rssi >= -75 -> 2
        rssi >= -85 -> 1
        else -> 0
    }
}
