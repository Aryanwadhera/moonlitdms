package company.moonlit.agent.wifi

import android.content.Context
import android.net.wifi.WifiConfiguration
import android.net.wifi.WifiManager
import android.os.Build
import company.moonlit.agent.admin.Dpm
import company.moonlit.agent.util.AgentStore

/**
 * Adds the store's pushed Wi-Fi networks with WifiManager (a device owner is exempt from the Android 10 restriction).
 * Passwords go straight into the system Wi-Fi configuration and are never stored by the agent or logged. Only networks this
 * agent created (their SSIDs are tracked in the Store) are ever updated or removed.
 */
@Suppress("DEPRECATION")
@android.annotation.SuppressLint("MissingPermission") // location is granted to the device-owner agent by the policy applier
class WifiApplier(private val ctx: Context, private val store: AgentStore) {
    private val wm get() = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager

    /** [pushed] null means the server did not send the field: nothing changes. */
    @Synchronized
    fun apply(pushed: List<PushedNetwork>?) {
        if (pushed == null) return
        if (!Dpm(ctx).isOwner) return
        try {
            // A failed read must not look like "nothing configured" (that would add duplicates on every sync).
            val configured = runCatching { wm.configuredNetworks }.getOrNull() ?: run { store.recordError("wifi.read_failed"); return }
            val bySsid = configured.mapNotNull { c -> WifiLogic.stripQuotes(c.SSID)?.let { it to c } }.toMap()
            val plan = WifiLogic.plan(pushed, store.managedWifiSsids, bySsid.keys)
            val managedAfter = HashSet(plan.managedAfter)
            for (n in plan.add) {
                val id = runCatching { wm.addNetwork(build(n)) }.getOrDefault(-1)
                if (id >= 0) {
                    runCatching { wm.enableNetwork(id, false) }
                } else {
                    managedAfter.remove(n.ssid)
                    store.recordError("wifi.add_failed")
                }
            }
            for (n in plan.update) {
                val existing = bySsid[n.ssid] ?: continue
                val cfg = build(n).apply { networkId = existing.networkId }
                val id = runCatching { wm.updateNetwork(cfg) }.getOrDefault(-1)
                if (id < 0) store.recordError("wifi.update_failed")
            }
            for (ssid in plan.remove) {
                val existing = bySsid[ssid] ?: continue
                runCatching { wm.removeNetwork(existing.networkId) }
            }
            runCatching { wm.saveConfiguration() }
            store.managedWifiSsids = managedAfter
            store.pushedWifiJson = WifiLogic.toPanelJson(pushed)
        } catch (t: Throwable) {
            store.recordError("wifi.apply_failed")
        }
    }

    /** Connects to an already configured network by SSID. Returns false when it is not configured. */
    fun connectConfigured(ssid: String): Boolean {
        val c = runCatching { wm.configuredNetworks }.getOrNull().orEmpty().firstOrNull { WifiLogic.stripQuotes(it.SSID) == ssid } ?: return false
        return runCatching {
            wm.disconnect()
            val ok = wm.enableNetwork(c.networkId, true)
            wm.reconnect()
            ok
        }.getOrDefault(false)
    }

    /** Adds (or replaces) a network the person typed a password for, then connects. Not tracked as pushed. */
    fun addAndConnect(ssid: String, security: String, password: String?, hidden: Boolean = false): Boolean {
        val n = PushedNetwork(ssid, security, hidden, password)
        val existing = runCatching { wm.configuredNetworks }.getOrNull().orEmpty().firstOrNull { WifiLogic.stripQuotes(it.SSID) == ssid }
        return runCatching {
            val id = if (existing != null) wm.updateNetwork(build(n).apply { networkId = existing.networkId }) else wm.addNetwork(build(n))
            if (id < 0) return@runCatching false
            wm.disconnect()
            val ok = wm.enableNetwork(id, true)
            wm.reconnect()
            ok
        }.getOrDefault(false)
    }

    private fun build(n: PushedNetwork): WifiConfiguration = WifiConfiguration().apply {
        SSID = "\"" + n.ssid + "\""
        hiddenSSID = n.hidden
        when (n.security) {
            WifiLogic.OPEN -> allowedKeyManagement.set(WifiConfiguration.KeyMgmt.NONE)
            WifiLogic.WPA3 -> {
                if (Build.VERSION.SDK_INT >= 30) allowedKeyManagement.set(WifiConfiguration.KeyMgmt.SAE) else allowedKeyManagement.set(WifiConfiguration.KeyMgmt.WPA_PSK)
                preSharedKey = quotePassword(n.password)
            }
            else -> {
                allowedKeyManagement.set(WifiConfiguration.KeyMgmt.WPA_PSK)
                preSharedKey = quotePassword(n.password)
            }
        }
    }

    /** A 64-digit hex key is passed as is, anything else as a quoted passphrase. */
    private fun quotePassword(pw: String?): String? {
        if (pw == null) return null
        return if (pw.length == 64 && pw.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }) pw else "\"" + pw + "\""
    }
}
