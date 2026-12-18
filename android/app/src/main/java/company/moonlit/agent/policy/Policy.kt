package company.moonlit.agent.policy

import org.json.JSONObject

/** `kiosk.fallbackUrl` is deprecated and ignored: the kiosk is always a native app. */
data class KioskPolicy(val mode: String, val pkg: String?)
data class RequiredApp(val appId: String, val minVersionCode: Long)
data class SystemUpdate(val type: String, val startMinutes: Int, val endMinutes: Int)

/** `apps`: "allowlist" suspends every launchable app outside the allowed set; anything else (or absent) is open. */
data class AppsPolicy(val mode: String, val allow: List<String>, val removeUnlisted: Boolean) {
    val isAllowlist: Boolean get() = mode == "allowlist"
}

/** Policy owned by moonlitdms (docs/AGENT.md section 7). Parsing is tolerant: every field is optional. */
data class Policy(
    val kiosk: KioskPolicy?,
    val requiredApps: List<RequiredApp>,
    val restrictions: List<String>,
    val keyguardDisabled: Boolean,
    val statusBarDisabled: Boolean,
    val stayOnWhilePluggedIn: Boolean,
    val systemUpdate: SystemUpdate?,
    val reportLocation: Boolean,
    val heartbeatSeconds: Int?,
    val pollSeconds: Int?,
    val apps: AppsPolicy? = null,
    val moonlitWallpaper: Boolean = false,
) {
    /** A policy with no kiosk (the demo profile): Home is the permanent app grid and there is no lock task. */
    val isOpenHome: Boolean get() = kiosk?.pkg == null

    companion object {
        fun parse(json: JSONObject): Policy {
            val k = json.optJSONObject("kiosk")
            val kiosk = k?.let {
                KioskPolicy(
                    mode = it.optString("mode", "single_app"),
                    pkg = it.optString("package").ifEmpty { null },
                )
            }
            val apps = json.optJSONArray("requiredApps")?.let { a ->
                (0 until a.length()).mapNotNull { i ->
                    a.optJSONObject(i)?.let { o ->
                        o.optString("appId").takeIf { s -> s.isNotEmpty() }
                            ?.let { id -> RequiredApp(id, o.optLong("minVersionCode", 0)) }
                    }
                }
            } ?: emptyList()
            val restrictions = json.optJSONArray("restrictions")?.let { a ->
                (0 until a.length()).map { a.getString(it) }
            } ?: emptyList()
            val su = json.optJSONObject("systemUpdate")?.let {
                SystemUpdate(it.optString("type", "automatic"), it.optInt("startMinutes", 120), it.optInt("endMinutes", 300))
            }
            val appsPolicy = json.optJSONObject("apps")?.let { o ->
                AppsPolicy(
                    mode = o.optString("mode", "open"),
                    allow = o.optJSONArray("allow")?.let { a -> (0 until a.length()).mapNotNull { i -> a.optString(i).trim().takeIf { x -> x.isNotEmpty() } } } ?: emptyList(),
                    removeUnlisted = o.optBoolean("removeUnlisted", false),
                )
            }
            return Policy(
                kiosk = kiosk,
                requiredApps = apps,
                restrictions = restrictions,
                keyguardDisabled = json.optBoolean("keyguardDisabled", false),
                statusBarDisabled = json.optBoolean("statusBarDisabled", false),
                stayOnWhilePluggedIn = json.optBoolean("stayOnWhilePluggedIn", false),
                systemUpdate = su,
                reportLocation = json.optBoolean("reportLocation", false),
                heartbeatSeconds = json.optInt("heartbeatSeconds", 0).takeIf { it > 0 },
                pollSeconds = json.optInt("pollSeconds", 0).takeIf { it > 0 },
                apps = appsPolicy,
                moonlitWallpaper = json.optBoolean("moonlitWallpaper", false),
            )
        }

        fun parse(text: String): Policy = parse(JSONObject(text))
    }
}

/** Maps the policy's restriction names onto android.os.UserManager DISALLOW_* keys. */
object RestrictionMapper {
    data class Result(val valid: List<String>, val unknown: List<String>)

    /**
     * policy name -> UserManager key. Most are identical; `no_debugging` is the documented alias for
     * DISALLOW_DEBUGGING_FEATURES ("no_debugging_features").
     */
    val TABLE: Map<String, String> = linkedMapOf(
        "no_factory_reset" to "no_factory_reset",
        "no_safe_boot" to "no_safe_boot",
        "no_usb_file_transfer" to "no_usb_file_transfer",
        "no_add_user" to "no_add_user",
        "no_remove_user" to "no_remove_user",
        "no_debugging" to "no_debugging_features",
        "no_debugging_features" to "no_debugging_features",
        "no_install_unknown_sources" to "no_install_unknown_sources",
        "no_install_apps" to "no_install_apps",
        "no_uninstall_apps" to "no_uninstall_apps",
        "no_config_date_time" to "no_config_date_time",
        "no_config_wifi" to "no_config_wifi",
        "no_config_bluetooth" to "no_config_bluetooth",
        "no_config_mobile_networks" to "no_config_mobile_networks",
        "no_config_tethering" to "no_config_tethering",
        "no_config_vpn" to "no_config_vpn",
        "no_config_credentials" to "no_config_credentials",
        "no_modify_accounts" to "no_modify_accounts",
        "no_mount_physical_media" to "no_physical_media",
        "no_physical_media" to "no_physical_media",
        "no_outgoing_calls" to "no_outgoing_calls",
        "no_sms" to "no_sms",
        "no_share_location" to "no_share_location",
        "no_airplane_mode" to "no_airplane_mode",
        "no_network_reset" to "no_network_reset",
        "no_control_apps" to "no_control_apps",
        "no_bluetooth" to "no_bluetooth",
        "no_adjust_volume" to "no_adjust_volume",
        "no_set_wallpaper" to "no_set_wallpaper",
        "no_cross_profile_copy_paste" to "no_cross_profile_copy_paste",
    )

    fun map(names: Collection<String>): Result {
        val valid = LinkedHashSet<String>()
        val unknown = ArrayList<String>()
        for (n in names) {
            val key = TABLE[n.trim().lowercase()]
            if (key != null) valid.add(key) else unknown.add(n)
        }
        return Result(valid.toList(), unknown)
    }

    /** Every key this agent may have applied; release clears all of these. */
    val ALL_KEYS: Set<String> = TABLE.values.toSet()
}
