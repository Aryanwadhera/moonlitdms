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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

object Kiosk {
    /** Options that start an activity (as a task root) directly in lock task mode. */
    fun lockTaskOptions(): Bundle = ActivityOptions.makeBasic().apply { setLockTaskEnabled(true) }.toBundle()

    /** True for a policy without a kiosk (the demo profile): no lock task, Home is the permanent app grid. */
    fun isOpenHome(ctx: Context): Boolean = ctx.graph.policy()?.isOpenHome == true

    /** True while the unlocked screens may be used: an unlocked session, or the demo profile's permanent open Home. */
    fun unlockedNow(ctx: Context): Boolean = SupportSession.isActive(ctx) || isOpenHome(ctx)

    /** Lock-task options, except during a support session (or on the demo profile), when lock task is deliberately off. */
    fun startOptions(ctx: Context): Bundle? = if (unlockedNow(ctx)) null else lockTaskOptions()

    private fun launchIntent(ctx: Context, pkg: String): Intent? =
        ctx.packageManager.getLaunchIntentForPackage(pkg)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)

    /** Launches the pinned app (or, with nothing pinned, the kiosk package) in lock task. False when it is not installed or has no launcher. */
    fun launch(ctx: Context, policy: Policy?): Boolean {
        val pkg = Launcher.pinned(ctx) ?: policy?.kiosk?.pkg ?: return false
        val intent = launchIntent(ctx, pkg) ?: return false
        return try {
            ctx.startActivity(intent, startOptions(ctx))
            KioskState.kioskLaunchedAt = System.currentTimeMillis()
            KioskState.frontPkg = pkg
            true
        } catch (e: Exception) {
            false
        }
    }

    /**
     * Brings the app that was in front back (focus after a notice) without resetting launch state: the app last opened from
     * the drawer or the pinned app, else the drawer itself.
     */
    fun focus(ctx: Context) {
        val pkg = KioskState.frontPkg ?: Launcher.pinned(ctx)
        val intent = pkg?.let { launchIntent(ctx, it) }
        if (intent == null) {
            runCatching { ctx.startActivity(Intent(ctx, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            return
        }
        runCatching { ctx.startActivity(intent, startOptions(ctx)) }
    }
}

/**
 * Unlocked mode (kept under the old "support session" name): lock task is OFF for the chosen time so staff can use the
 * normal Android OS (launcher, Settings, other apps). User restrictions stay on and nothing here can unenroll, factory
 * reset or release the device. It ends on timeout, "Lock now", a reboot or a remote `policy_change` / `lock`; then the
 * agent re-applies lock task and the preferred HOME and relaunches the kiosk.
 */
object SupportSession {
    fun isActive(ctx: Context): Boolean {
        val s = ctx.graph.store
        return SessionLogic.unlocked(s.fullSession, s.supportUntil, System.currentTimeMillis())
    }

    /** True during a Full unlock session (demo unit): no timer, normal Android, the Moonlit switcher on screen. */
    fun isFull(ctx: Context): Boolean = ctx.graph.store.fullSession

    /** [by] is "pin" (staff at the tablet) or "remote" (the `support_session` command). */
    fun start(ctx: Context, minutes: Int, by: String, codeId: String? = null, codeLabel: String? = null) {
        val g = ctx.graph
        val now = System.currentTimeMillis()
        val m = SupportTiming.clampMinutes(minutes)
        val until = SupportTiming.untilMs(now, m)
        val label = codeLabel?.takeIf { it.isNotBlank() } ?: if (by == "remote") SupportTiming.REMOTE_LABEL else SupportCodes.DEVICE_LABEL
        val s = g.store
        s.fullSession = false
        s.supportStartedAt = now
        s.supportUntil = until
        s.supportBy = by
        s.supportMinutes = m
        s.supportCodeId = codeId
        s.supportCodeLabel = label
        s.supportBootId = BootId.current(ctx)
        // Local audit, sent as telemetry `supportSession` in the next heartbeat.
        s.pendingSupportSession = SupportTiming.telemetry(now, until, by, codeId, label).toString()
        runCatching { g.applier.applySupportState(g.policy()) }
        SupportNotification.post(ctx, label, until)
    }

    /**
     * Opens a Full unlock session (the device PIN on a demo unit whose policy has `fullUnlock`): no timer, lock task off,
     * status bar on, every app the agent suspended is released, and the Moonlit switcher appears. The persisted flag is
     * what the rest of the agent reads; `supportUntil` is not used. A reboot, the Lock button, the `relock` command or a
     * policy without `fullUnlock` ends it.
     */
    fun startFull(ctx: Context, codeId: String? = null, codeLabel: String? = null) {
        val g = ctx.graph
        val now = System.currentTimeMillis()
        val label = codeLabel?.takeIf { it.isNotBlank() } ?: SupportCodes.DEVICE_LABEL
        val s = g.store
        s.supportUntil = 0
        s.supportMinutes = 0
        s.fullSession = true
        s.supportStartedAt = now
        s.supportBy = "pin"
        s.supportCodeId = codeId
        s.supportCodeLabel = label
        s.supportBootId = BootId.current(ctx)
        s.pendingSupportSession = SessionLogic.fullTelemetry(now, codeId, label).toString()
        runCatching { g.applier.applySupportState(g.policy()) }
        // Home becomes the tablet's own launcher for the session (relock makes the agent Home again).
        runCatching { g.applier.useStockHome() }
        SupportNotification.postFull(ctx)
        SwitcherController.sync(ctx)
        enforceAppsAsync(ctx) // unsuspends what the agent suspended; the runner skips enforcement while full
    }

    /** Adds the session's own duration again, capped at 4 hours from now. No code is needed while unlocked. Returns the new end time (0 when not unlocked). */
    fun extend(ctx: Context): Long {
        val s = ctx.graph.store
        if (s.fullSession) return 0 // no timer to extend
        val now = System.currentTimeMillis()
        if (!SupportTiming.isActive(s.supportUntil, now)) return 0
        val until = SupportTiming.extendedUntilMs(s.supportUntil, now, s.supportMinutes.takeIf { it > 0 } ?: SupportTiming.MIN_MINUTES)
        s.supportUntil = until
        s.pendingSupportSession = SupportTiming.telemetry(s.supportStartedAt, until, s.supportBy ?: "pin", s.supportCodeId, s.supportCodeLabel).toString()
        SupportNotification.post(ctx, s.supportCodeLabel ?: SupportCodes.DEVICE_LABEL, until)
        return until
    }

    /**
     * Ends the session (timed or full) and relocks: clears the session, re-applies the user restrictions, the lock-task
     * allowlist and features, the status bar and the preferred HOME, then relaunches the kiosk (which starts it in lock
     * task). After a full session it also re-runs the app lockdown, which suspends everything outside the allowlist again
     * (Play apps installed meanwhile are suspended, not uninstalled, when the policy has `fullUnlock`).
     * [relaunch] false is for boot, where the boot flow launches HOME itself.
     */
    fun end(ctx: Context, relaunch: Boolean = true) {
        val g = ctx.graph
        val wasFull = g.store.fullSession
        g.store.supportUntil = 0
        g.store.fullSession = false
        runCatching { g.applier.applySupportState(g.policy()) }
        runCatching { g.applier.reassertHome() }
        SupportNotification.cancel(ctx)
        SwitcherController.sync(ctx)
        // After a full session the stock launcher may still be in front: always bring the agent's Home back.
        if (relaunch || wasFull) runCatching { ctx.startActivity(HomeActivity.relaunchIntent(ctx)) }
        if (wasFull) enforceAppsAsync(ctx)
    }

    /** Runs the app lockdown off the calling thread (it may suspend apps), serialized with every other run. */
    private fun enforceAppsAsync(ctx: Context) {
        val app = ctx.applicationContext
        CoroutineScope(Dispatchers.IO).launch {
            runCatching { app.graph.lockdown.run(app.graph.policy()) }
        }
    }

    /** A remote `policy_change`, `lock` or `relock` ends an open session (timed or full). Does nothing when locked already. */
    fun relock(ctx: Context) {
        val s = ctx.graph.store
        if (SessionLogic.shouldRelockNow(s.fullSession, s.supportUntil)) end(ctx)
    }

    /** Ends a session that timed out or survived a reboot, or a full one whose policy lost `fullUnlock`. Safe to call at any time. */
    fun reconcile(ctx: Context, relaunch: Boolean = true) {
        val s = ctx.graph.store
        val reason = SessionLogic.reasonToEnd(s.fullSession, s.supportUntil, System.currentTimeMillis(), s.supportBootId, BootId.current(ctx), s.fullUnlockEnabled)
        if (reason != null) end(ctx, relaunch)
    }
}

/** The persistent unlocked-mode notification: who unlocked, when it relocks, with "Lock now" and "Extend" actions. */
object SupportNotification {
    private const val CHANNEL = "support_mode"
    private const val ID = 2

    fun post(ctx: Context, label: String, untilMs: Long) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Unlocked", NotificationManager.IMPORTANCE_LOW))
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        fun action(code: Int, a: String) = PendingIntent.getBroadcast(ctx, code, Intent(ctx, SupportActionReceiver::class.java).setAction(a).setPackage(ctx.packageName), flags)
        val open = PendingIntent.getActivity(ctx, 2, Intent(ctx, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags)
        val n: Notification = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(SupportTiming.unlockedText(label, untilMs))
            .setContentText("The tablet locks again when the timer ends")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setShowWhen(true)
            .setWhen(untilMs)
            .setContentIntent(open)
            .addAction(0, "Lock now", action(1, SupportActionReceiver.ACTION_LOCK_NOW))
            .addAction(0, "Extend", action(3, SupportActionReceiver.ACTION_EXTEND))
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .build()
        runCatching { nm.notify(ID, n) }
    }

    /** Full unlock: no timer, only "Lock". */
    fun postFull(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Unlocked", NotificationManager.IMPORTANCE_LOW))
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val lock = PendingIntent.getBroadcast(ctx, 1, Intent(ctx, SupportActionReceiver::class.java).setAction(SupportActionReceiver.ACTION_LOCK_NOW).setPackage(ctx.packageName), flags)
        val open = PendingIntent.getActivity(ctx, 2, Intent(ctx, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags)
        val n: Notification = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("Full unlock")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(open)
            .addAction(0, "Lock", lock)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .build()
        runCatching { nm.notify(ID, n) }
    }

    fun cancel(ctx: Context) {
        runCatching { ctx.getSystemService(NotificationManager::class.java).cancel(ID) }
    }
}

/** An id for the current boot, so "once per boot" and "a reboot ends the unlocked session" survive process restarts. */
object BootId {
    fun current(ctx: Context): String {
        val count = runCatching { Settings.Global.getInt(ctx.contentResolver, Settings.Global.BOOT_COUNT, -1) }.getOrDefault(-1)
        if (count >= 0) return "bc:$count"
        // No boot counter: the boot instant, rounded to absorb clock adjustments.
        val bootAt = System.currentTimeMillis() - SystemClock.elapsedRealtime()
        return "bt:" + bootAt / 120_000L
    }
}
