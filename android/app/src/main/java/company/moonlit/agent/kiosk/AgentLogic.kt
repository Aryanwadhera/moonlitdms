package company.moonlit.agent.kiosk

import org.json.JSONObject

/*
 * Pure decision logic for the agent UX (notices, kiosk updates, support sessions, Home routing, splash).
 * No Android types here, so it is unit-tested on the JVM.
 */

enum class NoticeStyle { INFO, WARNING }

/** What the on-screen notice says and for how long. [template] may contain `{n}`, the countdown in whole seconds. */
data class NoticeSpec(
    val template: String,
    val durationMs: Long,
    val style: NoticeStyle = NoticeStyle.INFO,
    val countdown: Boolean = false,
) {
    /** The text to show when [remainingMs] is left. */
    fun textAt(remainingMs: Long): String {
        if (!countdown) return template
        val n = ((remainingMs.coerceAtLeast(0) + 999) / 1000).toInt()
        return template.replace("{n}", n.toString())
    }
}

object Notices {
    const val SHORT_MS = 5_000L
    const val LEAD_MS = 2_000L
    const val REBOOT_MS = 10_000L
    const val WIPE_MS = 15_000L

    /** Installs show their notice until the install finishes (bounded), then a result notice. */
    const val INSTALL_HOLD_MS = 10 * 60_000L

    private val SILENT = setOf("sync_now", "refresh_telemetry")

    private val FALLBACK_LABELS = mapOf(
        "reboot" to "Restart",
        "wipe" to "Erase this tablet",
        "install_app" to "Install app",
        "update_app" to "Update app",
        "ring" to "Ring",
        "show_message" to "Message",
        "locate" to "Locate",
        "restart_kiosk_app" to "Restart Passport OS",
        "clear_app_data" to "Clear app data",
        "uninstall_app" to "Remove app",
        "policy_change" to "Policy update",
        "reset_unlock_pin" to "Staff PIN reset",
        "support_session" to "Unlocked",
        "release" to "Release this tablet",
        "lock" to "Lock",
        "relock" to "Lock now",
        "start_lost_mode" to "Lost mode",
        "stop_lost_mode" to "Lost mode off",
    )

    fun requesterSuffix(requestedByName: String?): String {
        val n = requestedByName?.trim()?.take(60).orEmpty()
        return if (n.isEmpty()) "" else " — requested by $n in MyMoonlit"
    }

    private fun headline(type: String, label: String?): String =
        label?.trim()?.take(80)?.takeIf { it.isNotEmpty() } ?: FALLBACK_LABELS[type] ?: "Moonlit"

    /** App name for install notices: params.appName, then name, then the package name, then the app id. */
    fun appName(params: JSONObject): String =
        listOf("appName", "name", "packageName", "appId").map { params.optString(it).trim() }.firstOrNull { it.isNotEmpty() }
            ?.take(40) ?: "app"

    /** The notice shown when [type] arrives, or null for commands that stay silent. */
    fun forCommand(type: String, label: String?, requestedByName: String?, params: JSONObject = JSONObject()): NoticeSpec? {
        if (type in SILENT) return null
        val by = requesterSuffix(requestedByName)
        return when (type) {
            "reboot" -> NoticeSpec("Restarting in {n}…$by", REBOOT_MS, NoticeStyle.INFO, countdown = true)
            "wipe" -> NoticeSpec("This tablet will be erased in {n}…$by", WIPE_MS, NoticeStyle.WARNING, countdown = true)
            "install_app", "update_app" -> NoticeSpec("Installing ${appName(params)}…$by", INSTALL_HOLD_MS)
            "lock", "relock", "start_lost_mode" -> NoticeSpec(headline(type, label) + by, LEAD_MS)
            else -> NoticeSpec(headline(type, label) + by, SHORT_MS)
        }
    }

    fun installDone(app: String, requestedByName: String?) = NoticeSpec("$app updated" + requesterSuffix(requestedByName), SHORT_MS)

    fun installFailed(app: String) = NoticeSpec("Could not install $app", SHORT_MS, NoticeStyle.WARNING)
}

/** The kiosk app the catalog says this device should run (`kioskApp` of `GET /agent/v1/policy`). */
data class KioskApp(val appId: String, val packageName: String, val versionCode: Long, val versionName: String?) {
    fun toJson(): JSONObject = JSONObject().put("appId", appId).put("packageName", packageName)
        .put("versionCode", versionCode).apply { versionName?.let { put("versionName", it) } }

    companion object {
        fun parse(o: JSONObject?): KioskApp? {
            if (o == null) return null
            val appId = o.optString("appId")
            val pkg = o.optString("packageName")
            val vc = o.optLong("versionCode", 0)
            if (appId.isEmpty() || pkg.isEmpty() || vc <= 0) return null
            return KioskApp(appId, pkg, vc, o.optString("versionName").ifEmpty { null })
        }

        fun parse(json: String?): KioskApp? = if (json.isNullOrBlank()) null else runCatching { parse(JSONObject(json)) }.getOrNull()
    }
}

enum class KioskAction { NONE, WAIT_CATALOG, INSTALL, UPDATE }

object KioskUpdate {
    /**
     * What to do about the kiosk app. [installed] is the installed versionCode (null when missing), [target] the
     * catalog's stable release, [policyPackage] `policy.kiosk.package`. A target for another package is ignored.
     * Never downgrades.
     */
    fun decide(installed: Long?, target: KioskApp?, policyPackage: String?): KioskAction {
        val t = target?.takeIf { policyPackage == null || it.packageName == policyPackage }
        if (t == null) return if (installed == null) KioskAction.WAIT_CATALOG else KioskAction.NONE
        if (installed == null) return KioskAction.INSTALL
        return if (t.versionCode > installed) KioskAction.UPDATE else KioskAction.NONE
    }

    /**
     * True when the agent should refetch the policy. A missing app always does (callers rate-limit). Otherwise a
     * heartbeat `kioskAppVersionCode` that differs from the installed version does, unless the stored target
     * already has that version and there is nothing to install (e.g. the server rolled back below what we run).
     */
    fun needsRefetch(installed: Long?, heartbeatVersion: Long?, stored: KioskApp?, policyPackage: String?): Boolean {
        if (installed == null) return true
        if (heartbeatVersion == null || heartbeatVersion == installed) return false
        if (stored?.versionCode == heartbeatVersion && decide(installed, stored, policyPackage) == KioskAction.NONE) return false
        return true
    }
}

object SupportTiming {
    const val MIN_MINUTES = 5
    const val MAX_MINUTES = 240
    /** Exit choices on the tablet: 15 minutes, 1 hour, 4 hours. */
    val STAFF_CHOICES_MIN = listOf(15, 60, 240)
    const val REMOTE_LABEL = "MyMoonlit admin"

    fun clampMinutes(m: Int): Int = m.coerceIn(MIN_MINUTES, MAX_MINUTES)

    /** Minutes from a remote `support_session` command; null when missing or not positive. Out of range is clamped. */
    fun remoteMinutes(raw: Int): Int? = if (raw <= 0) null else clampMinutes(raw)

    fun untilMs(nowMs: Long, minutes: Int): Long = nowMs + clampMinutes(minutes) * 60_000L

    /** "1 hour", "4 hours", "15 minutes". */
    fun durationLabel(minutes: Int): String = when {
        minutes % 60 == 0 && minutes >= 60 -> if (minutes == 60) "1 hour" else "${minutes / 60} hours"
        else -> "$minutes minutes"
    }

    /** Extend adds [minutes] again, but never lets the session end more than [MAX_MINUTES] from [nowMs]. Never shortens it. */
    fun extendedUntilMs(untilMs: Long, nowMs: Long, minutes: Int): Long {
        val cap = nowMs + MAX_MINUTES * 60_000L
        return maxOf(untilMs, minOf(untilMs + clampMinutes(minutes) * 60_000L, cap))
    }

    fun remainingMs(untilMs: Long, nowMs: Long): Long = (untilMs - nowMs).coerceAtLeast(0)

    fun isActive(untilMs: Long, nowMs: Long): Boolean = untilMs > nowMs

    /**
     * A session ends when its time is up, or when the device has rebooted since it started (a different boot id).
     * Nothing recorded (until == 0) means no session.
     */
    fun shouldEnd(untilMs: Long, nowMs: Long, startBootId: String?, currentBootId: String?): Boolean {
        if (untilMs == 0L) return false
        if (untilMs <= nowMs) return true
        return startBootId != null && currentBootId != null && startBootId != currentBootId
    }

    fun clock(remainingMs: Long): String {
        val s = (remainingMs.coerceAtLeast(0) + 999) / 1000
        return if (s >= 3600) "%d:%02d:%02d".format(s / 3600, (s % 3600) / 60, s % 60) else "%d:%02d".format(s / 60, s % 60)
    }

    /** Local wall-clock HH:MM of the relock time. */
    fun relockClock(untilMs: Long, tz: java.util.TimeZone = java.util.TimeZone.getDefault()): String {
        val f = java.text.SimpleDateFormat("HH:mm", java.util.Locale.US)
        f.timeZone = tz
        return f.format(java.util.Date(untilMs))
    }

    /** "Unlocked by <label> — relocks at HH:MM". */
    fun unlockedText(label: String, untilMs: Long, tz: java.util.TimeZone = java.util.TimeZone.getDefault()): String =
        "Unlocked by $label \u2014 relocks at ${relockClock(untilMs, tz)}"

    /** Telemetry `supportSession { startedAt, until, by, codeId?, codeLabel? }`; `by` is "pin" or "remote". */
    fun telemetry(startedAt: Long, until: Long, by: String, codeId: String? = null, codeLabel: String? = null): JSONObject {
        val j = JSONObject().put("startedAt", startedAt).put("until", until).put("by", if (by == "remote") "remote" else "pin")
        if (!codeId.isNullOrBlank()) j.put("codeId", codeId)
        if (!codeLabel.isNullOrBlank()) j.put("codeLabel", codeLabel)
        return j
    }
}

/** Why the kiosk is relocked, and what a relock must do. All of these end the unlocked session. */
enum class RelockReason { TIMEOUT, LOCK_NOW, REBOOT, REMOTE_POLICY_CHANGE, REMOTE_LOCK, REMOTE_RELOCK, FULL_REVOKED }

enum class RelockStep { CLEAR_SESSION, REAPPLY_LOCK_TASK_ALLOWLIST, REASSERT_PREFERRED_HOME, DISABLE_STATUS_BAR, RESTART_LOCK_TASK, RELAUNCH_KIOSK }

object Relock {
    /** The order matters: state first, then restrictions/HOME, then lock task, then the kiosk app. After a reboot the boot flow itself launches HOME. */
    fun steps(reason: RelockReason): List<RelockStep> {
        val all = listOf(
            RelockStep.CLEAR_SESSION, RelockStep.REAPPLY_LOCK_TASK_ALLOWLIST, RelockStep.REASSERT_PREFERRED_HOME,
            RelockStep.DISABLE_STATUS_BAR, RelockStep.RESTART_LOCK_TASK, RelockStep.RELAUNCH_KIOSK,
        )
        return if (reason == RelockReason.REBOOT) all - RelockStep.RELAUNCH_KIOSK else all
    }

    /** Remote commands that end an open unlocked session. `support_session` itself must not. */
    fun reasonForCommand(type: String): RelockReason? = when (type) {
        "policy_change" -> RelockReason.REMOTE_POLICY_CHANGE
        "lock" -> RelockReason.REMOTE_LOCK
        "relock" -> RelockReason.REMOTE_RELOCK
        else -> null
    }

    fun reasonForTick(untilMs: Long, nowMs: Long, startBootId: String?, currentBootId: String?): RelockReason? = when {
        !SupportTiming.shouldEnd(untilMs, nowMs, startBootId, currentBootId) -> null
        untilMs > nowMs -> RelockReason.REBOOT
        else -> RelockReason.TIMEOUT
    }

    /**
     * While unlocked the agent keeps the persistent preferred HOME (it shows the app launcher), so it is never cleared
     * and there is nothing to restore except re-asserting it. Whether to re-assert: always on relock, idempotent.
     */
    fun shouldReassertHome(sessionActive: Boolean, isOwner: Boolean): Boolean = !sessionActive && isOwner
}

/** One launchable app for the unlocked home screen. */
data class AppEntry(val pkg: String, val label: String)

object AppGrid {
    /**
     * Launchable apps for the grid: one per package, the agent itself left out, sorted by label (case-insensitive).
     * Suspended apps never show. With [allowedOnly] (an `apps` allowlist is in force) only those packages show.
     */
    fun select(
        entries: List<AppEntry>,
        ownPackage: String,
        isSuspended: (String) -> Boolean = { false },
        allowedOnly: Set<String>? = null,
    ): List<AppEntry> =
        entries.filter { it.pkg != ownPackage && it.pkg.isNotBlank() && !isSuspended(it.pkg) && (allowedOnly == null || it.pkg in allowedOnly) }
            .map { it.copy(label = it.label.ifBlank { it.pkg }) }
            .distinctBy { it.pkg }
            .sortedWith(compareBy({ it.label.lowercase() }, { it.pkg }))
}

/** What the Home screen should show. */
enum class HomeRoute { LOST, NOT_ENROLLED, SETUP, SUPPORT, FULL, OPEN_HOME, PANEL, LAUNCH_KIOSK, DRAWER }

object HomeRouter {
    /** A kiosk that exited sooner than this after launch is treated as a crash/exit, not a Home press. */
    const val PANEL_AFTER_MS = 3_000L
    const val PANEL_IDLE_MS = 60_000L

    /**
     * The device panel needs no PIN, whether or not a staff PIN exists: it is shown for a Home press on any enrolled,
     * non-lost device whose kiosk app is installed and was launched by us a moment ago. [forceRelaunch] is set by the
     * agent's own internal intents (support ended, kiosk restarted, ...), which must go straight back to the kiosk.
     */
    fun decide(
        lost: Boolean,
        enrolled: Boolean,
        kioskInstalled: Boolean,
        supportActive: Boolean,
        forceRelaunch: Boolean,
        panelOpen: Boolean,
        kioskLaunchedAt: Long,
        nowMs: Long,
        openHome: Boolean = false,
        fullSession: Boolean = false,
        pinned: Boolean = true,
    ): HomeRoute = when {
        lost -> HomeRoute.LOST
        !enrolled -> HomeRoute.NOT_ENROLLED
        // Full unlock: Home is the app grid for good (no kiosk redirect, no relaunch) until the session ends.
        fullSession -> HomeRoute.FULL
        // A policy without a kiosk (the demo profile): the app grid is Home for good, with no lock task.
        openHome -> HomeRoute.OPEN_HOME
        // Unlocked mode wins over Setup: with no kiosk app installed yet, an "Unlock" or remote support_session must
        // show the unlocked grid and never be bounced back to the Setup screen (which re-enters lock task).
        supportActive -> HomeRoute.SUPPORT
        // Without the kiosk app, the Device panel is reachable from the Setup screen's "Device info" button.
        !kioskInstalled -> if (panelOpen) HomeRoute.PANEL else HomeRoute.SETUP
        // Not pinned (agent >= 1.6.0): Home is the Moonlit app drawer. The agent's own "go back" intents land there too.
        !pinned -> if (panelOpen && !forceRelaunch) HomeRoute.PANEL else HomeRoute.DRAWER
        // Pinned: the old single-app kiosk, with the pinned app in place of the kiosk app.
        forceRelaunch -> HomeRoute.LAUNCH_KIOSK
        panelOpen -> HomeRoute.PANEL
        kioskLaunchedAt > 0 && nowMs - kioskLaunchedAt > PANEL_AFTER_MS -> HomeRoute.PANEL
        else -> HomeRoute.LAUNCH_KIOSK
    }

    /** "Unlock" asks for a code when at least one exists; otherwise the panel says how to get one. */
    fun exitNeedsCode(codesPresent: Boolean): Boolean = codesPresent

    const val NO_CODE_MESSAGE = SupportCodes.NO_CODE_MESSAGE
}

object SplashLogic {
    const val DURATION_MS = 2_500L
    const val MAX_WIDTH_FRACTION = 0.40
    const val MAX_HEIGHT_FRACTION = 0.50

    /** Once per boot: show unless this boot id was already splashed. */
    fun shouldShow(currentBootId: String, lastShownBootId: String?): Boolean = currentBootId != lastShownBootId

    /** Logo size on screen: aspect preserved, at most 40% of the width and 50% of the height, never upscaled. */
    fun fit(screenW: Int, screenH: Int, imgW: Int, imgH: Int): Pair<Int, Int> {
        if (screenW <= 0 || screenH <= 0 || imgW <= 0 || imgH <= 0) return 0 to 0
        val scale = minOf(screenW * MAX_WIDTH_FRACTION / imgW, screenH * MAX_HEIGHT_FRACTION / imgH, 1.0)
        return maxOf(1, (imgW * scale).toInt()) to maxOf(1, (imgH * scale).toInt())
    }
}

/** Short error codes for the Setup screen; never contains URLs, hosts or file contents. */
object SetupErrors {
    fun code(t: Throwable): String {
        val m = (t.message ?: "").lowercase()
        return when {
            t is company.moonlit.agent.commands.InstallFailure -> t.code
            "sha256" in m -> "SHA256_MISMATCH"
            "signing cert" in m -> "CERT_MISMATCH"
            "package name mismatch" in m -> "PACKAGE_MISMATCH"
            "unparseable" in m -> "BAD_APK"
            "unsigned" in m -> "APK_UNSIGNED"
            "install failed" in m -> Regex("status (-?\\d+)").find(m)?.let { "INSTALL_" + it.groupValues[1] } ?: "INSTALL_FAILED"
            t is company.moonlit.agent.net.UnauthorizedException -> "AUTH"
            t is company.moonlit.agent.net.DmsException -> "HTTP_" + t.httpCode
            t is java.io.IOException -> "NETWORK"
            else -> "ERROR"
        }
    }
}
