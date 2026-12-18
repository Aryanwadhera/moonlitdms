package company.moonlit.agent.policy

import android.content.Context
import android.os.Bundle
import company.moonlit.agent.admin.Dpm
import company.moonlit.agent.util.AgentStore
import java.security.MessageDigest

/**
 * Managed configuration for the Passport OS apps (docs/AGENT.md, "Integration with the kiosk app"). Pure rules, unit-tested.
 * The map holds only identifiers the tablet already shows on its Device panel: no secrets, no tokens, no policy data.
 */
object PassportConfig {
    val PASSPORT_PACKAGES = listOf("co.passportos.counter", "co.passportos.counter.demo")
    const val DEVICE_URL_BASE = "https://www.mymoonlit.com/staff/devices/"

    /** Null when the Moonlit device id is unknown (nothing useful to write yet). Keys and values are all strings. */
    fun build(moonlitDeviceId: String?, assetTag: String?, serial: String?, hasKiosk: Boolean): Map<String, String>? {
        val id = moonlitDeviceId?.trim().orEmpty()
        if (id.isEmpty()) return null
        return linkedMapOf(
            "moonlitDeviceId" to id,
            "assetTag" to assetTag?.trim().orEmpty(),
            "serial" to serial?.trim().orEmpty(),
            "profile" to if (hasKiosk) "store" else "demo",
            "deviceUrl" to DEVICE_URL_BASE + id,
        )
    }

    /** The Passport packages plus the policy kiosk package when it is a different one. */
    fun targets(kioskPackage: String?): List<String> =
        (PASSPORT_PACKAGES + listOfNotNull(kioskPackage?.trim()?.takeIf { it.isNotEmpty() })).distinct()

    /** Stable fingerprint of what would be written (map plus target packages), to skip writes that change nothing. */
    fun fingerprint(map: Map<String, String>, targets: List<String>): String {
        val sb = StringBuilder()
        for (t in targets.sorted()) sb.append("p=").append(t).append('\n')
        for ((k, v) in map.toSortedMap()) sb.append(k).append('=').append(v).append('\n')
        return MessageDigest.getInstance("SHA-256").digest(sb.toString().toByteArray()).joinToString("") { "%02x".format(it) }
    }

    /** True when a write is needed. [force] is used after a kiosk install. */
    fun needsWrite(storedHash: String?, newHash: String, force: Boolean): Boolean = force || storedHash != newHash
}

/** Writes the managed config with DevicePolicyManager. Harmless when a package is not installed yet. Never throws. */
class PassportConfigApplier(private val ctx: Context, private val store: AgentStore) {
    fun apply(policy: Policy?, force: Boolean = false) {
        val d = Dpm(ctx)
        if (!d.isOwner) return
        val map = PassportConfig.build(store.moonlitDeviceId, store.assetTag, store.deviceSerial, policy?.kiosk?.pkg != null) ?: return
        val targets = PassportConfig.targets(policy?.kiosk?.pkg)
        val hash = PassportConfig.fingerprint(map, targets)
        if (!PassportConfig.needsWrite(store.passportConfigHash, hash, force)) return
        val bundle = Bundle().apply { for ((k, v) in map) putString(k, v) }
        var ok = true
        for (pkg in targets) {
            try {
                d.dpm.setApplicationRestrictions(d.admin, pkg, bundle)
            } catch (e: Exception) {
                ok = false
                store.recordError("passport.config_failed")
            }
        }
        if (ok) store.passportConfigHash = hash
    }
}
