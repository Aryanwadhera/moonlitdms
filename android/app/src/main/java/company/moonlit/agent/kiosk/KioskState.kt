package company.moonlit.agent.kiosk

import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.os.Process
import company.moonlit.agent.util.AgentStore
import org.json.JSONObject

/** In-process view of which agent screens are visible, used to infer whether the kiosk is in front. */
object KioskState {
    @Volatile var agentScreenVisible: Boolean = false
    @Volatile var kioskLaunchedAt: Long = 0
    /** The app last opened from the drawer (null while the drawer itself is in front). Notices give focus back to it. */
    @Volatile var frontPkg: String? = null
    /** True while "Leave Store Lock" (the code screen in exit mode) is open, so Home does not open a second one. */
    @Volatile var exitPromptOpen: Boolean = false
}

/**
 * Builds the `kiosk` telemetry block. `inLockTask` is read from ActivityManager. `foreground` uses
 * UsageStats when the app has usage access; otherwise it is an inference (see README): lock task active,
 * no agent screen visible, and the kiosk was launched by us.
 */
class KioskMonitor(private val ctx: Context, private val store: AgentStore) {

    fun snapshot(kioskPackage: String?): JSONObject {
        val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val inLock = am.lockTaskModeState != ActivityManager.LOCK_TASK_MODE_NONE
        val fg = foreground(kioskPackage, inLock)
        val now = System.currentTimeMillis()
        if (fg) store.lastKioskForegroundAt = now
        return JSONObject()
            .put("package", kioskPackage ?: JSONObject.NULL)
            .put("inLockTask", inLock)
            .put("foreground", fg)
            .put("lastForegroundAt", store.lastKioskForegroundAt)
    }

    /** Same inference as the `kiosk.foreground` telemetry, without recording anything. */
    fun isForeground(pkg: String?): Boolean {
        if (pkg == null) return false
        val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        return foreground(pkg, am.lockTaskModeState != ActivityManager.LOCK_TASK_MODE_NONE)
    }

    private fun foreground(pkg: String?, inLock: Boolean): Boolean {
        if (pkg == null) return false
        usageForeground(pkg)?.let { return it }
        return inLock && !KioskState.agentScreenVisible && KioskState.kioskLaunchedAt > 0
    }

    private fun usageForeground(pkg: String): Boolean? {
        return try {
            val ops = ctx.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
            @Suppress("DEPRECATION")
            val mode = ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)
            if (mode != AppOpsManager.MODE_ALLOWED) return null
            val usm = ctx.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
            val end = System.currentTimeMillis()
            val ev = usm.queryEvents(end - 24 * 3_600_000L, end)
            val e = UsageEvents.Event()
            var lastPkg: String? = null
            var lastType = 0
            while (ev.hasNextEvent()) {
                ev.getNextEvent(e)
                if (e.eventType == UsageEvents.Event.ACTIVITY_RESUMED || e.eventType == UsageEvents.Event.ACTIVITY_PAUSED) {
                    lastPkg = e.packageName
                    lastType = e.eventType
                }
            }
            lastPkg == pkg && lastType == UsageEvents.Event.ACTIVITY_RESUMED
        } catch (t: Throwable) {
            null
        }
    }
}
