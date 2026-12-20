package company.moonlit.agent.util

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/** Minimal string store so the logic that persists state can be unit-tested without Android. */
interface KvStore {
    fun getString(key: String): String?
    fun putString(key: String, value: String?)
}

class MemoryKv : KvStore {
    private val m = HashMap<String, String>()
    override fun getString(key: String): String? = m[key]
    override fun putString(key: String, value: String?) {
        if (value == null) m.remove(key) else m[key] = value
    }
}

class PrefsKv(private val prefs: SharedPreferences) : KvStore {
    override fun getString(key: String): String? = prefs.getString(key, null)
    override fun putString(key: String, value: String?) {
        prefs.edit().apply { if (value == null) remove(key) else putString(key, value) }.apply()
    }
}

/**
 * Persistent agent state. Lives in app-private SharedPreferences; the manifest sets
 * allowBackup=false and data-extraction rules exclude everything, so it never leaves the device.
 * It holds no secrets (the device private key is in the Keystore).
 */
class AgentStore(private val kv: KvStore) {
    constructor(ctx: Context) : this(PrefsKv(ctx.applicationContext.getSharedPreferences("agent_state", Context.MODE_PRIVATE)))

    var dmsUrl: String?
        get() = kv.getString("dmsUrl")
        set(v) = kv.putString("dmsUrl", v)
    var agentDeviceId: String?
        get() = kv.getString("agentDeviceId")
        set(v) = kv.putString("agentDeviceId", v)
    var assetTag: String?
        get() = kv.getString("assetTag")
        set(v) = kv.putString("assetTag", v)

    /** The MyMoonlit device id (devices._id), from the register response or the policy `device` block. */
    var moonlitDeviceId: String?
        get() = kv.getString("moonlitDeviceId")
        set(v) = kv.putString("moonlitDeviceId", v)
    var deviceSerial: String?
        get() = kv.getString("deviceSerial")
        set(v) = kv.putString("deviceSerial", v)

    /** Fingerprint of the last managed config written for the Passport apps. */
    var passportConfigHash: String?
        get() = kv.getString("passportConfigHash")
        set(v) = kv.putString("passportConfigHash", v)

    /** Last `showing` from Passport OS's ISSUE_SCREEN broadcast, and when it arrived (epoch ms). */
    var issueShowing: Boolean
        get() = kv.getString("issueShowing") == "1"
        set(v) = kv.putString("issueShowing", if (v) "1" else null)
    var issueAt: Long
        get() = kv.getString("issueAt")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("issueAt", if (v == 0L) null else v.toString())

    /** Device name from the register response, when the server sends one. */
    var deviceName: String?
        get() = kv.getString("deviceName")
        set(v) = kv.putString("deviceName", v)

    /** `kioskApp` from `GET /agent/v1/policy` (the catalog's stable release of the kiosk package), raw JSON. */
    var kioskAppJson: String?
        get() = kv.getString("kioskAppJson")
        set(v) = kv.putString("kioskAppJson", v)

    var pendingDmsUrl: String?
        get() = kv.getString("pendingDmsUrl")
        set(v) = kv.putString("pendingDmsUrl", v)
    var pendingEnrollToken: String?
        get() = kv.getString("pendingEnrollToken")
        set(v) = kv.putString("pendingEnrollToken", v)

    /**
     * True after the server answered 401 AGENT_REVOKED. This never relaxes enforcement: the last applied policy and
     * the kiosk stay in force. It only stops command polling and shows "Needs re-enrollment" in the support screen.
     * Cleared by a successful authenticated call or a successful (re-)enrollment.
     */
    var revoked: Boolean
        get() = kv.getString("revoked") == "1"
        set(v) = kv.putString("revoked", if (v) "1" else null)

    /** Normalized exit codes (JSON array) from the last policy fetch. Null means not fetched yet; "[]" means none. */
    var supportCodesJson: String?
        get() = kv.getString("supportCodesJson")
        set(v) = kv.putString("supportCodesJson", v)

    /** Support PIN verifier from `GET /agent/v1/policy` (`supportPin`), raw JSON. Null means support exit disabled. */
    var supportPinJson: String?
        get() = kv.getString("supportPinJson")
        set(v) = kv.putString("supportPinJson", v)

    var pollSeconds: Int
        get() = kv.getString("pollSeconds")?.toIntOrNull() ?: 15
        set(v) = kv.putString("pollSeconds", v.toString())
    var heartbeatSeconds: Int
        get() = kv.getString("heartbeatSeconds")?.toIntOrNull() ?: 60
        set(v) = kv.putString("heartbeatSeconds", v.toString())

    var serverOffsetMs: Long
        get() = kv.getString("serverOffsetMs")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("serverOffsetMs", v.toString())

    var policyJson: String?
        get() = kv.getString("policyJson")
        set(v) = kv.putString("policyJson", v)
    var policyVersion: Long
        get() = kv.getString("policyVersion")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("policyVersion", v.toString())
    var policyVersionApplied: Long
        get() = kv.getString("policyVersionApplied")?.toLongOrNull() ?: -1L
        set(v) = kv.putString("policyVersionApplied", v.toString())
    var appliedRestrictions: Set<String>
        get() = jsonStrings(kv.getString("appliedRestrictions")).toSet()
        set(v) = kv.putString("appliedRestrictions", JSONArray(v.toList()).toString())

    var lostMessage: String?
        get() = kv.getString("lostMessage")
        set(v) = kv.putString("lostMessage", v)
    var lostPhone: String?
        get() = kv.getString("lostPhone")
        set(v) = kv.putString("lostPhone", v)
    var lostMode: Boolean
        get() = kv.getString("lostMode") == "1"
        set(v) = kv.putString("lostMode", if (v) "1" else null)
    var lastLostLocationAt: Long
        get() = kv.getString("lastLostLocationAt")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("lastLostLocationAt", v.toString())

    var supportUntil: Long
        get() = kv.getString("supportUntil")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("supportUntil", v.toString())
    /** True while a Full unlock session is open (demo unit). It has no timer: `supportUntil` is irrelevant. */
    var fullSession: Boolean
        get() = kv.getString("fullSession") == "1"
        set(v) = kv.putString("fullSession", if (v) "1" else null)

    /** The last policy response had `fullUnlock: true`: the device PIN opens full unlock, and removeUnlisted never uninstalls. */
    var fullUnlockEnabled: Boolean
        get() = kv.getString("fullUnlockEnabled") == "1"
        set(v) = kv.putString("fullUnlockEnabled", if (v) "1" else "0")

    /** False until a policy fetch by agent >= 1.5.0 has recorded [fullUnlockEnabled] (an update triggers one refetch). */
    val fullUnlockKnown: Boolean get() = kv.getString("fullUnlockEnabled") != null

    /** Store Lock setting (agent >= 1.7.0): a swipe up from an app goes to the Moonlit drawer. Default on; changed with a code. */
    var swipeToDrawer: Boolean
        get() = kv.getString("swipeToDrawer") != "0"
        set(v) = kv.putString("swipeToDrawer", if (v) "1" else "0")

    /** The app locked in from the Moonlit drawer (agent >= 1.6.0); null means Home is the drawer. Survives reboots. */
    var pinnedPackage: String?
        get() = kv.getString("pinnedPackage")
        set(v) = kv.putString("pinnedPackage", v)

    /** The stock launcher made the preferred HOME during a full unlock, so relock can clear exactly that preference. */
    var stockHomePkg: String?
        get() = kv.getString("stockHomePkg")
        set(v) = kv.putString("stockHomePkg", v)

    /** Packages whose POST_NOTIFICATIONS this agent denied (the notification lockdown). Only these are ever restored. */
    var notifDeniedPackages: Set<String>
        get() = jsonStrings(kv.getString("notifDeniedPackages")).toSet()
        set(v) = kv.putString("notifDeniedPackages", JSONArray(v.toList()).toString())

    /** Packages this agent hid for the assistant block (Gemini, the Google app). Only these are ever unhidden. */
    var hiddenAssistantPackages: Set<String>
        get() = jsonStrings(kv.getString("hiddenAssistantPackages")).toSet()
        set(v) = kv.putString("hiddenAssistantPackages", JSONArray(v.toList()).toString())

    /** Packages launched through the agent's grid or the switcher, newest first (max 8). */
    var recentApps: List<String>
        get() = jsonStrings(kv.getString("recentApps"))
        set(v) = kv.putString("recentApps", JSONArray(v).toString())

    var supportStartedAt: Long
        get() = kv.getString("supportStartedAt")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("supportStartedAt", v.toString())
    /** "pin" or "remote". */
    var supportBy: String?
        get() = kv.getString("supportBy")
        set(v) = kv.putString("supportBy", v)
    /** Which code opened the session (for telemetry and the banner); label is "MyMoonlit admin" for remote. */
    var supportCodeId: String?
        get() = kv.getString("supportCodeId")
        set(v) = kv.putString("supportCodeId", v)
    var supportCodeLabel: String?
        get() = kv.getString("supportCodeLabel")
        set(v) = kv.putString("supportCodeLabel", v)
    /** Minutes of the current session; "Extend" adds the same amount again. */
    var supportMinutes: Int
        get() = kv.getString("supportMinutes")?.toIntOrNull() ?: 0
        set(v) = kv.putString("supportMinutes", v.toString())
    var supportBootId: String?
        get() = kv.getString("supportBootId")
        set(v) = kv.putString("supportBootId", v)
    /** Local audit of the last support session, sent once as telemetry `supportSession` then cleared. */
    var pendingSupportSession: String?
        get() = kv.getString("pendingSupportSession")
        set(v) = kv.putString("pendingSupportSession", v)
    /** Boot id for which the startup splash was already shown. */
    var lastSplashBootId: String?
        get() = kv.getString("lastSplashBootId")
        set(v) = kv.putString("lastSplashBootId", v)
    var pinFailures: Int
        get() = kv.getString("pinFailures")?.toIntOrNull() ?: 0
        set(v) = kv.putString("pinFailures", v.toString())
    var pinLockedUntil: Long
        get() = kv.getString("pinLockedUntil")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("pinLockedUntil", v.toString())

    var lastHeartbeatAt: Long
        get() = kv.getString("lastHeartbeatAt")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("lastHeartbeatAt", v.toString())
    var lastKioskForegroundAt: Long
        get() = kv.getString("lastKioskForegroundAt")?.toLongOrNull() ?: 0L
        set(v) = kv.putString("lastKioskForegroundAt", v.toString())

    /** `{commandId, versionCode}` of an `update_app` for the agent itself, acked after the process is replaced. */
    var pendingSelfUpdate: String?
        get() = kv.getString("pendingSelfUpdate")
        set(v) = kv.putString("pendingSelfUpdate", v)

    /** Package names of catalog apps this agent resolved or installed (reported in telemetry). */
    var catalogPackages: Set<String>
        get() = jsonStrings(kv.getString("catalogPackages")).toSet()
        set(v) = kv.putString("catalogPackages", JSONArray(v.toList()).toString())

    /** Packages this agent suspended for the `apps` allowlist. Only these are ever unsuspended. */
    var suspendedPackages: Set<String>
        get() = jsonStrings(kv.getString("suspendedPackages")).toSet()
        set(v) = kv.putString("suspendedPackages", JSONArray(v.toList()).toString())

    /** Policy version for which the Moonlit wallpaper was last set (-1: never). */
    var wallpaperAppliedVersion: Long
        get() = kv.getString("wallpaperAppliedVersion")?.toLongOrNull() ?: -1L
        set(v) = kv.putString("wallpaperAppliedVersion", v.toString())

    /** SSIDs of the Wi-Fi networks this agent added from the policy. Passwords are never stored here. */
    var managedWifiSsids: Set<String>
        get() = jsonStrings(kv.getString("managedWifiSsids")).toSet()
        set(v) = kv.putString("managedWifiSsids", JSONArray(v.toList()).toString())

    /** Pushed store networks `[{ssid, security, hidden}]` for the Wi-Fi panel. No passwords. */
    var pushedWifiJson: String?
        get() = kv.getString("pushedWifiJson")
        set(v) = kv.putString("pushedWifiJson", v)

    /** Support contact from `GET /agent/v1/policy` (`support`). */
    var supportEmail: String?
        get() = kv.getString("supportEmail")
        set(v) = kv.putString("supportEmail", v)
    var supportPhone: String?
        get() = kv.getString("supportPhone")
        set(v) = kv.putString("supportPhone", v)

    /** Help requests waiting for a connection (max 3), raw JSON array. */
    var helpQueueJson: String?
        get() = kv.getString("helpQueueJson")
        set(v) = kv.putString("helpQueueJson", v)

    /** Recent error codes: [{code, at}], newest last, capped. */
    fun recordError(code: String, at: Long = System.currentTimeMillis()) {
        val arr = runCatching { JSONArray(kv.getString("errors") ?: "[]") }.getOrDefault(JSONArray())
        arr.put(JSONObject().put("code", code).put("at", at))
        val trimmed = JSONArray()
        for (i in maxOf(0, arr.length() - 20) until arr.length()) trimmed.put(arr.get(i))
        kv.putString("errors", trimmed.toString())
    }

    fun takeErrors(): JSONArray {
        val arr = runCatching { JSONArray(kv.getString("errors") ?: "[]") }.getOrDefault(JSONArray())
        kv.putString("errors", null)
        return arr
    }

    val isEnrolled: Boolean get() = !agentDeviceId.isNullOrEmpty() && !dmsUrl.isNullOrEmpty()

    /** Any agentDeviceId stored, revoked or not. Enrollment is refused for a registered device. */
    val isRegistered: Boolean get() = !agentDeviceId.isNullOrEmpty()

    fun clearAll() {
        listOf(
            "dmsUrl", "agentDeviceId", "assetTag", "pendingDmsUrl", "pendingEnrollToken", "policyJson",
            "policyVersion", "policyVersionApplied", "appliedRestrictions", "lostMode", "lostMessage", "lostPhone",
            "supportUntil", "catalogPackages", "errors", "revoked", "supportPinJson", "deviceName", "kioskAppJson",
            "supportStartedAt", "supportBy", "supportCodesJson", "supportCodeId", "supportCodeLabel", "supportMinutes", "supportBootId", "pendingSupportSession",
            "suspendedPackages", "wallpaperAppliedVersion", "managedWifiSsids", "pushedWifiJson", "supportEmail", "supportPhone", "helpQueueJson",
            "moonlitDeviceId", "deviceSerial", "passportConfigHash", "issueShowing", "issueAt", "fullSession", "fullUnlockEnabled", "recentApps",
            "pinnedPackage", "stockHomePkg", "notifDeniedPackages", "hiddenAssistantPackages", "swipeToDrawer",
        ).forEach { kv.putString(it, null) }
    }

    val kvStore: KvStore get() = kv

    private fun jsonStrings(s: String?): List<String> {
        if (s.isNullOrEmpty()) return emptyList()
        return runCatching {
            val a = JSONArray(s)
            (0 until a.length()).map { a.getString(it) }
        }.getOrDefault(emptyList())
    }
}
