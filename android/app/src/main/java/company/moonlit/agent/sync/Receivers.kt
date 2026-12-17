package company.moonlit.agent.sync

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import company.moonlit.agent.kiosk.HomeActivity
import company.moonlit.agent.kiosk.SupportSession

/** Starts the agent after boot and after the app itself is updated. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
                if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
                    // A reboot ends support mode: restore the lock-task allowlist before anything else.
                    runCatching { SupportSession.reconcile(context, relaunch = false) }
                }
                AgentService.scheduleWatchdog(context)
                // Always start: a 401 or a revoked agent never stops the service or the kiosk.
                AgentService.start(context)
                // Start the HOME activity too; it shows the startup splash once per boot, then routes normally.
                if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
                    runCatching { context.startActivity(Intent(context, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                }
            }
        }
    }
}

/** The "Lock now" and "Extend" actions of the unlocked-mode notification. */
class SupportActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_LOCK_NOW -> SupportSession.end(context)
            ACTION_EXTEND -> SupportSession.extend(context)
        }
    }

    companion object {
        const val ACTION_LOCK_NOW = "company.moonlit.agent.SUPPORT_LOCK_NOW"
        const val ACTION_EXTEND = "company.moonlit.agent.SUPPORT_EXTEND"
    }
}

/** Every 15 minutes: restart the service if the process was killed and nothing brought it back. */
class WatchdogWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        AgentService.start(applicationContext)
        return Result.success()
    }
}
