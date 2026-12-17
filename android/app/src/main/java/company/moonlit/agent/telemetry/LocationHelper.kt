package company.moonlit.agent.telemetry

import android.annotation.SuppressLint
import android.content.Context
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import android.os.Looper
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import kotlin.coroutines.resume

/** Location without Play Services: LocationManager only. */
class LocationHelper(private val ctx: Context) {
    private val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager

    private fun providers(): List<String> = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
        .filter { runCatching { lm.isProviderEnabled(it) }.getOrDefault(false) }

    @SuppressLint("MissingPermission")
    fun lastKnown(maxAgeMs: Long = 10 * 60_000L): Location? = try {
        providers().mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }
            .filter { System.currentTimeMillis() - it.time <= maxAgeMs }
            .maxByOrNull { it.time }
    } catch (e: SecurityException) {
        null
    }

    /** A fresh fix, or null after [timeoutMs]. */
    @SuppressLint("MissingPermission")
    suspend fun fresh(timeoutMs: Long = 20_000L): Location? {
        val ps = providers()
        if (ps.isEmpty()) return null
        return try {
            withTimeoutOrNull(timeoutMs) {
                suspendCancellableCoroutine<Location?> { cont ->
                    if (Build.VERSION.SDK_INT >= 30) {
                        val sig = CancellationSignal()
                        cont.invokeOnCancellation { sig.cancel() }
                        lm.getCurrentLocation(ps.first(), sig, ctx.mainExecutor) { loc -> if (cont.isActive) cont.resume(loc) }
                    } else {
                        @Suppress("DEPRECATION")
                        val l = object : LocationListener {
                            override fun onLocationChanged(location: Location) {
                                if (cont.isActive) cont.resume(location)
                            }

                            @Deprecated("legacy")
                            override fun onStatusChanged(provider: String?, status: Int, extras: android.os.Bundle?) {}
                            override fun onProviderEnabled(provider: String) {}
                            override fun onProviderDisabled(provider: String) {}
                        }
                        @Suppress("DEPRECATION")
                        lm.requestSingleUpdate(ps.first(), l, Looper.getMainLooper())
                        cont.invokeOnCancellation { lm.removeUpdates(l) }
                    }
                }
            }
        } catch (e: SecurityException) {
            null
        }
    }

    /** Fresh if possible, else a recent cached fix. */
    suspend fun best(): Location? = fresh() ?: lastKnown(60 * 60_000L)

    companion object {
        fun toJson(l: Location): JSONObject = JSONObject()
            .put("lat", l.latitude).put("lng", l.longitude)
            .put("accuracyM", l.accuracy.toDouble()).put("at", l.time)
    }
}
