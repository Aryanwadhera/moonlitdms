package company.moonlit.agent.sync

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import company.moonlit.agent.graph

/** Starts the agent after boot and after the app itself is updated. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
                AgentService.scheduleWatchdog(context)
                val s = context.graph.store
                if ((s.isEnrolled || s.pendingEnrollToken != null) && !s.unmanaged) AgentService.start(context)
            }
        }
    }
}

/** Every 15 minutes: restart the service if the process was killed and nothing brought it back. */
class WatchdogWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val s = applicationContext.graph.store
        if ((s.isEnrolled || s.pendingEnrollToken != null) && !s.unmanaged) AgentService.start(applicationContext)
        return Result.success()
    }
}
