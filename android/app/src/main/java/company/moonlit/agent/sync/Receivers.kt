package company.moonlit.agent.sync

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters

/** Starts the agent after boot and after the app itself is updated. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
                AgentService.scheduleWatchdog(context)
                // Always start: a 401 or a revoked agent never stops the service or the kiosk.
                AgentService.start(context)
            }
        }
    }
}

/** Every 15 minutes: restart the service if the process was killed and nothing brought it back. */
class WatchdogWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        AgentService.start(applicationContext)
        return Result.success()
    }
}
