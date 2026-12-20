package company.moonlit.agent.kiosk

/*
 * Pure decision logic for "Full unlock" (agent >= 1.5.0, docs/AGENT.md section 7): the demo tablet's device PIN opens a
 * normal Android session with no timer. No Android types here, so it is unit-tested on the JVM.
 */

/** What an unlocked session is. */
enum class SessionMode { LOCKED, TIMED, FULL }

object SessionLogic {
    /** The code id of the device's own PIN. Only this one opens a full unlock. */
    const val DEVICE_CODE_ID = "device"

    /** [full] is the persisted full-session flag; [supportUntil] is the timed session's end (0 = none). A full session has no timer. */
    fun mode(full: Boolean, supportUntil: Long, nowMs: Long): SessionMode = when {
        full -> SessionMode.FULL
        supportUntil > nowMs -> SessionMode.TIMED
        else -> SessionMode.LOCKED
    }

    fun unlocked(full: Boolean, supportUntil: Long, nowMs: Long): Boolean = mode(full, supportUntil, nowMs) != SessionMode.LOCKED

    /** True when anything is recorded that [SupportSession.reconcile] must look at (a timed session, expired or not, or a full one). */
    fun recorded(full: Boolean, supportUntil: Long): Boolean = full || supportUntil != 0L

    enum class Entry { FULL, TIMED }

    /**
     * Which session a correct staff code opens. Full unlock opens only with the device PIN or the Moonlit staff code, and only when the last policy had
     * `fullUnlock: true`. Store unlock codes (and the device PIN without the flag) keep opening the normal timed session.
     */
    fun entryFor(codeId: String, fullUnlockEnabled: Boolean): Entry =
        if (fullUnlockEnabled && (codeId == DEVICE_CODE_ID || codeId == CodeRoles.STAFF_ID)) Entry.FULL else Entry.TIMED

    /**
     * Whether the recorded session must end now. A timed session ends on timeout or a reboot (see [SupportTiming.shouldEnd]).
     * A full session has no timer: it ends on a reboot since it started, when the boot id it started on is unknown (fail
     * safe), or when the policy no longer has `fullUnlock`. Nothing recorded means nothing to end.
     */
    fun reasonToEnd(
        full: Boolean,
        supportUntil: Long,
        nowMs: Long,
        startBootId: String?,
        currentBootId: String?,
        fullUnlockEnabled: Boolean,
    ): RelockReason? {
        if (full) {
            return when {
                startBootId == null || currentBootId == null || startBootId != currentBootId -> RelockReason.REBOOT
                !fullUnlockEnabled -> RelockReason.FULL_REVOKED
                else -> null
            }
        }
        return Relock.reasonForTick(supportUntil, nowMs, startBootId, currentBootId)
    }

    /** `relock` and the Lock button end whatever is recorded, timed or full. */
    fun shouldRelockNow(full: Boolean, supportUntil: Long): Boolean = recorded(full, supportUntil)

    /** Telemetry `supportSession` for a full session: no timer, so `until` is the start. `full: true` tells the server. */
    fun fullTelemetry(startedAt: Long, codeId: String?, codeLabel: String?): org.json.JSONObject =
        SupportTiming.telemetry(startedAt, startedAt, "pin", codeId, codeLabel).put("full", true)
}

/**
 * User restrictions during a full unlock. The policy's restrictions stay on, EXCEPT [CLEARED_WHILE_FULL], which are lifted
 * so a Google account can be added and Play can install. [NEVER_CLEARED] protect enrollment and are never lifted. The
 * keys here are the UserManager names (what [company.moonlit.agent.policy.RestrictionMapper] produces).
 */
object FullUnlockRestrictions {
    val CLEARED_WHILE_FULL: Set<String> = setOf("no_modify_accounts", "no_install_apps")
    val NEVER_CLEARED: Set<String> = setOf(
        "no_factory_reset", "no_safe_boot", "no_debugging_features", "no_usb_file_transfer", "no_install_unknown_sources",
    )

    /** The restrictions that should be in force: [wanted] (from the policy), minus the lifted ones while [full]. */
    fun effective(wanted: Set<String>, full: Boolean): Set<String> =
        if (!full) wanted else wanted.filter { it !in CLEARED_WHILE_FULL || it in NEVER_CLEARED }.toSet()

    /** What full unlock temporarily clears from the restrictions currently [applied]. Empty when not full. */
    fun toClear(applied: Set<String>, wanted: Set<String>, full: Boolean): Set<String> = applied - effective(wanted, full)

    /** What ending it puts back: every wanted restriction that is not currently applied. */
    fun toRestore(applied: Set<String>, wanted: Set<String>): Set<String> = wanted - applied
}

/** The Moonlit switcher's "Recent" list: the last [MAX] apps launched through the agent's grid or switcher, newest first. */
object RecentApps {
    const val MAX = 8

    /** [pkg] moves to the front (no duplicates); the list is capped at [MAX]. The agent itself is never recorded. */
    fun push(current: List<String>, pkg: String, own: String = ""): List<String> {
        if (pkg.isBlank() || pkg == own) return current.take(MAX)
        return (listOf(pkg) + current.filter { it != pkg }).take(MAX)
    }

    /** The entries to show: recorded order kept, only apps that are still launchable and not suspended, capped at [MAX]. */
    fun visible(recent: List<String>, available: Set<String>): List<String> = recent.filter { it in available }.distinct().take(MAX)
}
