package company.moonlit.agent.kiosk

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.StatFs
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.graph
import java.net.Inet4Address
import java.text.DateFormat
import java.util.Date

/**
 * Read-only device facts for the Setup screen and the Device panel. Nothing secret: no ICCIDs, no policy PIN,
 * no tokens. Every row is individually guarded so one failing source never blanks the screen.
 */
object DeviceInfo {
    private inline fun row(out: MutableList<Pair<String, String>>, label: String, block: () -> String?) {
        val v = runCatching(block).getOrNull()
        out.add(label to (v?.takeIf { it.isNotBlank() } ?: "—"))
    }

    fun rows(ctx: Context, compact: Boolean = false): List<Pair<String, String>> {
        val g = ctx.graph
        val s = g.store
        val out = ArrayList<Pair<String, String>>()
        row(out, "Asset tag") { s.assetTag }
        row(out, "Device name") { s.deviceName }
        if (!compact) row(out, "Serial") { serial() }
        row(out, "Model") { "${Build.MANUFACTURER} ${Build.MODEL}".trim() }
        row(out, "Android") { "${Build.VERSION.RELEASE} (patch ${Build.VERSION.SECURITY_PATCH})" }
        row(out, "Agent") { "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})" }
        if (!compact) row(out, "Passport OS") { kioskVersion(ctx) }
        row(out, "Wi-Fi") { network(ctx) }
        row(out, "Battery") { battery(ctx) }
        row(out, "Free storage") { freeStorage() }
        row(out, "Last sync") { if (s.lastHeartbeatAt == 0L) "never" else DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM).format(Date(s.lastHeartbeatAt)) }
        row(out, "Managed") { managedState(ctx) }
        return out
    }

    /** Facts the tablet knows itself, for the unlocked Device details screen. */
    fun liveRows(ctx: Context): List<Pair<String, String>> {
        val out = ArrayList<Pair<String, String>>()
        row(out, "Battery") { battery(ctx) }
        row(out, "Free storage") { freeStorage() }
        row(out, "Wi-Fi") { network(ctx) }
        row(out, "Android") { "${Build.VERSION.RELEASE} (patch ${Build.VERSION.SECURITY_PATCH})" }
        row(out, "Agent") { "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})" }
        row(out, "Passport OS") { kioskVersion(ctx) }
        return out
    }

    fun kioskVersion(ctx: Context): String {
        val pkg = ctx.graph.policy()?.kiosk?.pkg ?: return "not configured"
        val info = runCatching { ctx.packageManager.getPackageInfo(pkg, 0) }.getOrNull() ?: return "not installed"
        return "${info.versionName ?: "?"} (${info.longVersionCode})"
    }

    fun managedState(ctx: Context): String {
        val g = ctx.graph
        return when {
            !g.store.isEnrolled -> "Not enrolled"
            g.store.revoked -> "Enrolled, needs re-enrollment"
            g.dpm.isOwner -> "Managed by Moonlit"
            else -> "Enrolled (not device owner)"
        }
    }

    @SuppressLint("HardwareIds", "MissingPermission")
    private fun serial(): String? = runCatching { Build.getSerial() }.getOrNull()?.takeIf { it.isNotEmpty() && it != Build.UNKNOWN }

    @SuppressLint("MissingPermission")
    private fun network(ctx: Context): String {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val net = cm.activeNetwork ?: return "Not connected"
        val caps = cm.getNetworkCapabilities(net)
        val ip = cm.getLinkProperties(net)?.linkAddresses?.firstOrNull { it.address is Inet4Address }?.address?.hostAddress
        if (caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) != true) {
            val kind = when {
                caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true -> "Cellular"
                caps?.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true -> "Ethernet"
                else -> "Connected"
            }
            return listOfNotNull(kind, ip).joinToString(", ")
        }
        @Suppress("DEPRECATION")
        val info = (ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager).connectionInfo
        val ssid = info?.ssid?.takeIf { it != WifiManager.UNKNOWN_SSID && it != "<unknown ssid>" }?.trim('"') ?: "Wi-Fi"
        val signal = info?.rssi?.takeIf { it > -127 }?.let { signalWord(it) + " ($it dBm)" }
        return listOfNotNull(ssid, signal, ip).joinToString(", ")
    }

    fun signalWord(rssi: Int): String = when {
        rssi >= -55 -> "excellent"
        rssi >= -67 -> "good"
        rssi >= -80 -> "fair"
        else -> "weak"
    }

    private fun battery(ctx: Context): String? {
        val i: Intent = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return null
        val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
        if (level < 0 || scale <= 0) return null
        val status = i.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        return "${level * 100 / scale}%" + if (charging) ", charging" else ""
    }

    private fun freeStorage(): String {
        val s = StatFs(Environment.getDataDirectory().path)
        return "%.1f GB of %.1f GB".format(s.availableBytes / 1e9, s.totalBytes / 1e9)
    }
}
