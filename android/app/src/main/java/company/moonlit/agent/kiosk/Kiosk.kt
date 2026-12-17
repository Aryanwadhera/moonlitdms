package company.moonlit.agent.kiosk

import android.app.ActivityOptions
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import androidx.core.app.NotificationCompat
import company.moonlit.agent.R
import company.moonlit.agent.graph
import company.moonlit.agent.policy.Policy
import company.moonlit.agent.sync.SupportActionReceiver

object Kiosk {
    /** Options that start an activity (as a task root) directly in lock task mode. */
    fun lockTaskOptions(): Bundle = ActivityOptions.makeBasic().apply { setLockTaskEnabled(true) }.toBundle()

    /** Lock-task options, except during a support session, when lock task is deliberately off. */
    fun startOptions(ctx: Context): Bundle? = if (SupportSession.isActive(ctx)) null else lockTaskOptions()

    private fun launchIntent(ctx: Context, pkg: String): Intent? =
        ctx.packageManager.getLaunchIntentForPackage(pkg)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)

    /** Launches the kiosk package in lock task. Returns false when it is not installed or has no launcher. */
    fun launch(ctx: Context, policy: Policy?): Boolean {
        val pkg = policy?.kiosk?.pkg ?: return false
        val intent = launchIntent(ctx, pkg) ?: return false
        return try {
            ctx.startActivity(intent, startOptions(ctx))
            KioskState.kioskLaunchedAt = System.currentTimeMillis()
            true
        } catch (e: Exception) {
            false
        }
    }

    /** Brings the already-running kiosk task back to the front (focus after a notice) without resetting launch state. */
    fun focus(ctx: Context) {
        val pkg = ctx.graph.policy()?.kiosk?.pkg ?: return
        val intent = launchIntent(ctx, pkg) ?: return
        runCatching { ctx.startActivity(intent, startOptions(ctx)) }
    }
}

/**
 * Support mode: lock task is OFF for the chosen time so staff can use Settings (for example Wi-Fi). User restrictions
 * stay on and nothing here can unenroll, factory reset or release the device. It ends on timeout, on "Lock now",
 * or on a reboot, and then lock task is re-entered and the kiosk relaunched.
 */
object SupportSession {
    fun isActive(ctx: Context): Boolean = SupportTiming.isActive(ctx.graph.store.supportUntil, System.currentTimeMillis())

    /** [by] is "pin" (staff at the tablet) or "remote" (the `support_session` command). */
    fun start(ctx: Context, minutes: Int, by: String) {
        val g = ctx.graph
        val now = System.currentTimeMillis()
        val until = SupportTiming.untilMs(now, minutes)
        val s = g.store
        s.supportStartedAt = now
        s.supportUntil = until
        s.supportBy = by
        s.supportBootId = BootId.current(ctx)
        // Local audit, sent as telemetry `supportSession` in the next heartbeat.
        s.pendingSupportSession = SupportTiming.telemetry(now, until, by).toString()
        runCatching { g.applier.applySupportState(g.policy()) }
        SupportNotification.post(ctx, until)
    }

    /** Ends the session and re-enters lock task. [relaunch] sends Home straight back to the kiosk app. */
    fun end(ctx: Context, relaunch: Boolean = true) {
        val g = ctx.graph
        g.store.supportUntil = 0
        runCatching { g.applier.applySupportState(g.policy()) }
        SupportNotification.cancel(ctx)
        if (relaunch) runCatching { ctx.startActivity(HomeActivity.relaunchIntent(ctx)) }
    }

    /** Ends a session that timed out or survived a reboot. Safe to call at any time. */
    fun reconcile(ctx: Context, relaunch: Boolean = true) {
        val s = ctx.graph.store
        if (SupportTiming.shouldEnd(s.supportUntil, System.currentTimeMillis(), s.supportBootId, BootId.current(ctx))) end(ctx, relaunch)
    }
}

/** The persistent "Support mode" notification: time left (system countdown) and a "Lock now" action. */
object SupportNotification {
    private const val CHANNEL = "support_mode"
    private const val ID = 2

    fun post(ctx: Context, untilMs: Long) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Support mode", NotificationManager.IMPORTANCE_LOW))
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val lockNow = PendingIntent.getBroadcast(
            ctx, 1, Intent(ctx, SupportActionReceiver::class.java).setAction(SupportActionReceiver.ACTION_LOCK_NOW).setPackage(ctx.packageName), flags,
        )
        val open = PendingIntent.getActivity(ctx, 2, Intent(ctx, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags)
        val n: Notification = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("Support mode is on")
            .setContentText("The tablet locks again when the timer ends")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setShowWhen(true)
            .setWhen(untilMs)
            .setContentIntent(open)
            .addAction(0, "Lock now", lockNow)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .build()
        runCatching { nm.notify(ID, n) }
    }

    fun cancel(ctx: Context) {
        runCatching { ctx.getSystemService(NotificationManager::class.java).cancel(ID) }
    }
}

/** An id for the current boot, so "once per boot" and "a reboot ends support mode" survive process restarts. */
object BootId {
    fun current(ctx: Context): String {
        val count = runCatching { Settings.Global.getInt(ctx.contentResolver, Settings.Global.BOOT_COUNT, -1) }.getOrDefault(-1)
        if (count >= 0) return "bc:$count"
        // No boot counter: the boot instant, rounded to absorb clock adjustments.
        val bootAt = System.currentTimeMillis() - SystemClock.elapsedRealtime()
        return "bt:" + bootAt / 120_000L
    }
}
