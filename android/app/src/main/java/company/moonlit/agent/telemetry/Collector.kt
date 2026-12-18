package company.moonlit.agent.telemetry

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import android.os.SystemClock
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.admin.Dpm
import company.moonlit.agent.kiosk.KioskApp
import company.moonlit.agent.kiosk.KioskMonitor
import company.moonlit.agent.policy.Policy
import company.moonlit.agent.util.AgentStore
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address

/**
 * Gathers telemetry (docs/AGENT.md section 5). Every section is individually guarded: a failure records
 * an error code (no values, no identifiers) and the rest is still sent.
 */
class Collector(private val ctx: Context, private val store: AgentStore) {
    private val location = LocationHelper(ctx)
    private val kioskMonitor = KioskMonitor(ctx, store)

    private inline fun section(code: String, block: () -> Unit) {
        try {
            block()
        } catch (t: Throwable) {
            store.recordError("telemetry.$code")
        }
    }

    suspend fun collect(policy: Policy?, includeLocation: Boolean): JSONObject {
        val t = JSONObject()
        section("battery") { t.put("battery", battery()) }
        section("storage") { t.put("storage", storage()) }
        section("memory") { t.put("memory", memory()) }
        section("os") { t.put("os", os()) }
        section("uptime") {
            val up = SystemClock.elapsedRealtime()
            t.put("uptimeMs", up)
            t.put("bootAt", System.currentTimeMillis() - up)
        }
        section("network") { t.put("network", network()) }
        section("sims") { sims()?.let { t.put("sims", it) } }
        section("kiosk") { t.put("kiosk", kioskMonitor.snapshot(policy?.kiosk?.pkg)) }
        section("apps") { t.put("apps", apps(policy)) }
        section("screen") { t.put("screenOn", (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).isInteractive) }
        if (includeLocation) {
            section("location") {
                location.lastKnown(2 * 60_000L)?.let { t.put("location", LocationHelper.toJson(it)) }
                    ?: location.fresh(10_000L)?.let { t.put("location", LocationHelper.toJson(it)) }
            }
        }
        t.put("agentVersion", AGENT_VERSION)
        t.put("policyVersionApplied", store.policyVersionApplied)
        t.put("errors", store.takeErrors())
        return t
    }

    private fun battery(): JSONObject {
        val i: Intent? = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val o = JSONObject()
        if (i == null) return o
        val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
        if (level >= 0 && scale > 0) o.put("pct", level * 100 / scale)
        val status = i.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        o.put("charging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL)
        o.put(
            "plugged",
            when (i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)) {
                BatteryManager.BATTERY_PLUGGED_AC -> "ac"
                BatteryManager.BATTERY_PLUGGED_USB -> "usb"
                BatteryManager.BATTERY_PLUGGED_WIRELESS -> "wireless"
                else -> "none"
            },
        )
        o.put(
            "health",
            when (i.getIntExtra(BatteryManager.EXTRA_HEALTH, 0)) {
                BatteryManager.BATTERY_HEALTH_GOOD -> "good"
                BatteryManager.BATTERY_HEALTH_OVERHEAT -> "overheat"
                BatteryManager.BATTERY_HEALTH_DEAD -> "dead"
                BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE -> "over_voltage"
                BatteryManager.BATTERY_HEALTH_COLD -> "cold"
                BatteryManager.BATTERY_HEALTH_UNSPECIFIED_FAILURE -> "failure"
                else -> "unknown"
            },
        )
        val temp = i.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
        if (temp != Int.MIN_VALUE) o.put("tempC", temp / 10.0)
        return o
    }

    private fun storage(): JSONObject {
        val s = StatFs(Environment.getDataDirectory().path)
        return JSONObject().put("freeBytes", s.availableBytes).put("totalBytes", s.totalBytes)
    }

    private fun memory(): JSONObject {
        val mi = ActivityManager.MemoryInfo()
        (ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).getMemoryInfo(mi)
        return JSONObject().put("availBytes", mi.availMem).put("totalBytes", mi.totalMem)
    }

    private fun os(): JSONObject = JSONObject()
        .put("androidVersion", Build.VERSION.RELEASE)
        .put("sdk", Build.VERSION.SDK_INT)
        .put("securityPatch", Build.VERSION.SECURITY_PATCH)
        .put("buildId", Build.ID)

    @SuppressLint("MissingPermission", "HardwareIds")
    private fun network(): JSONObject {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val net = cm.activeNetwork
        val caps = net?.let { cm.getNetworkCapabilities(it) }
        val type = when {
            caps == null -> "none"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "none"
        }
        val o = JSONObject().put("type", type)
        o.put(
            "state",
            company.moonlit.agent.net.Connectivity.wireState(
                hasNetwork = caps != null,
                hasInternet = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true,
                validated = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true,
                captive = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL) == true,
            ),
        )
        if (net != null) {
            cm.getLinkProperties(net)?.linkAddresses?.firstOrNull { it.address is Inet4Address }
                ?.let { o.put("ip", it.address.hostAddress) }
        }
        if (type == "wifi") {
            @Suppress("DEPRECATION")
            val info = (ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager).connectionInfo
            info?.ssid?.takeIf { it != WifiManager.UNKNOWN_SSID && it != "<unknown ssid>" }
                ?.let { o.put("ssid", it.trim('"')) }
            info?.rssi?.takeIf { it > -127 }?.let { o.put("rssi", it) }
            o.put("weak", company.moonlit.agent.net.Connectivity.weakWifi(info?.rssi?.takeIf { it > -127 }))
        }
        val tm = ctx.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
        tm.networkOperatorName?.takeIf { it.isNotEmpty() }?.let { o.put("carrier", it) }
        if (type == "cellular") {
            runCatching { tm.signalStrength?.level }.getOrNull()?.let { o.put("signalLevel", it) }
        }
        return o
    }

    @SuppressLint("MissingPermission")
    private fun sims(): JSONArray? {
        val sm = ctx.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as SubscriptionManager
        val list = sm.activeSubscriptionInfoList ?: return null
        val a = JSONArray()
        for (s in list) {
            val o = JSONObject().put("slot", s.simSlotIndex)
            s.iccId?.takeIf { it.isNotEmpty() }?.let { o.put("iccid", it) }
            s.carrierName?.toString()?.takeIf { it.isNotEmpty() }?.let { o.put("carrier", it) }
            @Suppress("DEPRECATION")
            s.number?.takeIf { it.isNotEmpty() }?.let { o.put("phoneNumber", it) }
            a.put(o)
        }
        return a
    }

    /** The kiosk package plus every catalog package this agent resolved or installed, reported when installed. */
    private fun apps(policy: Policy?): JSONArray {
        val a = JSONArray()
        val pm = ctx.packageManager
        for (p in AppsReport.packages(store.catalogPackages, policy?.kiosk?.pkg, KioskApp.parse(store.kioskAppJson)?.packageName)) {
            runCatching {
                val pi = pm.getPackageInfo(p, 0)
                a.put(JSONObject().put("package", p).put("versionName", pi.versionName ?: "").put("versionCode", pi.longVersionCode))
            }
        }
        return a
    }

    companion object {
        val AGENT_VERSION: String = "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"
    }
}

/** Which packages the `apps` telemetry covers. Pure, unit-tested. */
object AppsReport {
    fun packages(catalog: Set<String>, kioskPolicyPkg: String?, kioskCatalogPkg: String?): List<String> =
        (catalog + listOfNotNull(kioskPolicyPkg, kioskCatalogPkg)).filter { it.isNotBlank() }.distinct().sorted()
}

/** Hardware identity for registration. Needs device owner for serial/IMEI/MAC on modern Android. */
object HardwareInfo {
    @SuppressLint("HardwareIds", "MissingPermission")
    fun collect(ctx: Context): JSONObject {
        val h = JSONObject()
            .put("brand", Build.BRAND).put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL)
            .put("androidVersion", Build.VERSION.RELEASE).put("sdk", Build.VERSION.SDK_INT)
            .put("securityPatch", Build.VERSION.SECURITY_PATCH)
        runCatching { Build.getSerial() }.getOrNull()
            ?.takeIf { it.isNotEmpty() && it != Build.UNKNOWN }?.let { h.put("serial", it) }
        val tm = ctx.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
        runCatching { tm.getImei(0) }.getOrNull()?.takeIf { it.isNotEmpty() }?.let { h.put("imei", it) }
        runCatching { tm.getImei(1) }.getOrNull()?.takeIf { it.isNotEmpty() }?.let { h.put("imei2", it) }
        val dpm = Dpm(ctx)
        runCatching { dpm.dpm.getWifiMacAddress(dpm.admin) }.getOrNull()?.takeIf { it.isNotEmpty() }?.let { h.put("wifiMac", it) }
        return h
    }
}
