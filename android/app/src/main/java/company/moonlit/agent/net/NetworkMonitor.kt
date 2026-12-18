package company.moonlit.agent.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import company.moonlit.agent.wifi.WifiLogic
import java.util.concurrent.CopyOnWriteArrayList

/** online: the default network is VALIDATED. no_internet: connected but not validated (or captive). offline: no network. */
enum class ConnState(val wire: String) { ONLINE("online"), NO_INTERNET("no_internet"), OFFLINE("offline") }

/** Pure rules for the connectivity state and the banner. Unit-tested. */
object Connectivity {
    fun classify(hasNetwork: Boolean, hasInternet: Boolean, validated: Boolean, captive: Boolean): ConnState = when {
        !hasNetwork -> ConnState.OFFLINE
        hasInternet && validated && !captive -> ConnState.ONLINE
        else -> ConnState.NO_INTERNET
    }

    /** Telemetry `network.state`: like [classify], but a network behind a captive portal reports "captive". */
    fun wireState(hasNetwork: Boolean, hasInternet: Boolean, validated: Boolean, captive: Boolean): String =
        if (hasNetwork && captive) "captive" else classify(hasNetwork, hasInternet, validated, captive).wire

    /** Telemetry `network.weak`: Wi-Fi signal level 0 or 1 on a 0..4 scale (Android's -100..-55 dBm range split in 4 steps). */
    fun weakWifi(rssi: Int?): Boolean {
        if (rssi == null) return false
        val level = ((rssi + 100) * 4 / 45).coerceIn(0, 4)
        return level <= 1
    }

    /** The banner only appears after the problem lasted this long. */
    const val BANNER_DELAY_MS = 10_000L
    const val BACK_ONLINE_MS = 3_000L

    sealed class Banner {
        data object Hidden : Banner()
        data class Problem(val state: ConnState) : Banner()
        data object BackOnline : Banner()
    }

    /**
     * [notOnlineSince] is when the current non-online stretch started (0 while online). [problemShown] says the problem banner
     * is on screen now, [backOnlineSince] when the "Back online" toast started (0 when not showing).
     */
    fun banner(state: ConnState, notOnlineSince: Long, nowMs: Long, problemShown: Boolean, backOnlineSince: Long): Banner {
        if (state != ConnState.ONLINE) {
            return if (notOnlineSince > 0 && nowMs - notOnlineSince > BANNER_DELAY_MS) Banner.Problem(state) else Banner.Hidden
        }
        if (problemShown) return Banner.BackOnline
        if (backOnlineSince > 0 && nowMs - backOnlineSince < BACK_ONLINE_MS) return Banner.BackOnline
        return Banner.Hidden
    }

    fun title(state: ConnState): String = if (state == ConnState.OFFLINE) "No internet" else "Wi-Fi connected but no internet"

    /** One line for the Setup screen and the Device panel. */
    fun describe(state: ConnState, ssid: String?): String = when (state) {
        ConnState.ONLINE -> "Online" + (ssid?.let { " (Wi-Fi $it)" } ?: "")
        ConnState.NO_INTERNET -> "Connected" + (ssid?.let { " to $it" } ?: "") + " but no internet"
        ConnState.OFFLINE -> "Offline: no Wi-Fi connection"
    }
}

data class NetSnapshot(val state: ConnState, val notOnlineSince: Long, val ssid: String?, val rssi: Int?)

/**
 * Watches the default network with a ConnectivityManager callback. Thread-safe; cheap to read. Started once by the service and
 * by any screen that needs it ([start] is idempotent).
 */
class NetworkMonitor(private val ctx: Context) {
    private val cm = ctx.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private val wm get() = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
    private val listeners = CopyOnWriteArrayList<(NetSnapshot) -> Unit>()
    @Volatile private var state = ConnState.OFFLINE
    @Volatile private var notOnlineSince = 0L
    @Volatile private var network: Network? = null
    @Volatile private var started = false
    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(n: Network) {
            network = n
            evaluate(cm.getNetworkCapabilities(n))
        }

        override fun onCapabilitiesChanged(n: Network, caps: NetworkCapabilities) {
            network = n
            evaluate(caps)
        }

        override fun onLost(n: Network) {
            if (network == n) network = null
            evaluate(null)
        }
    }

    @Synchronized
    fun start() {
        if (started) return
        started = true
        runCatching { cm.registerDefaultNetworkCallback(callback) }.onFailure { started = false }
        network = cm.activeNetwork
        evaluate(network?.let { cm.getNetworkCapabilities(it) })
    }

    private fun evaluate(caps: NetworkCapabilities?) {
        val next = Connectivity.classify(
            hasNetwork = caps != null,
            hasInternet = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true,
            validated = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true,
            captive = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL) == true,
        )
        val prev = state
        state = next
        if (next == ConnState.ONLINE) notOnlineSince = 0L
        else if (prev == ConnState.ONLINE || notOnlineSince == 0L) notOnlineSince = System.currentTimeMillis()
        val s = snapshot()
        for (l in listeners) runCatching { l(s) }
    }

    fun snapshot(): NetSnapshot {
        val wifi = state != ConnState.OFFLINE && network?.let { cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) } == true
        var ssid: String? = null
        var rssi: Int? = null
        if (wifi) {
            @Suppress("DEPRECATION")
            val info = runCatching { wm.connectionInfo }.getOrNull()
            ssid = WifiLogic.stripQuotes(info?.ssid)
            rssi = info?.rssi?.takeIf { it > -127 }
        }
        return NetSnapshot(state, notOnlineSince, ssid, rssi)
    }

    fun addListener(l: (NetSnapshot) -> Unit) {
        listeners.add(l)
    }

    fun removeListener(l: (NetSnapshot) -> Unit) {
        listeners.remove(l)
    }

    /** "Try again": asks Android to re-validate the current network and the Wi-Fi stack to reconnect. */
    @Suppress("DEPRECATION")
    fun recheck() {
        network?.let { runCatching { cm.reportNetworkConnectivity(it, false) } }
        if (state != ConnState.ONLINE) runCatching { wm.reconnect() }
    }
}
