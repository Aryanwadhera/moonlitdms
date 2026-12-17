package company.moonlit.agent.kiosk

import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import company.moonlit.agent.graph
import company.moonlit.agent.policy.Policy

object Kiosk {
    /** Options that start an activity (as a task root) directly in lock task mode. */
    fun lockTaskOptions(): Bundle = ActivityOptions.makeBasic().apply { setLockTaskEnabled(true) }.toBundle()

    /** Launches the kiosk package in lock task. Returns false when it is not installed or has no launcher. */
    fun launch(ctx: Context, policy: Policy?): Boolean {
        val pkg = policy?.kiosk?.pkg ?: return false
        val intent = ctx.packageManager.getLaunchIntentForPackage(pkg) ?: return false
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        return try {
            ctx.startActivity(intent, lockTaskOptions())
            KioskState.kioskLaunchedAt = System.currentTimeMillis()
            true
        } catch (e: Exception) {
            false
        }
    }
}

/** A 5-minute window in which the support screen may use Wi-Fi settings. It never exposes unenroll/reset/disable. */
object SupportSession {
    const val DURATION_MS = 5 * 60_000L

    fun isActive(ctx: Context): Boolean = ctx.graph.store.supportUntil > System.currentTimeMillis()

    fun start(ctx: Context) {
        val g = ctx.graph
        g.store.supportUntil = System.currentTimeMillis() + DURATION_MS
        val settingsPkg = ctx.packageManager.resolveActivity(Intent(Settings.ACTION_WIFI_SETTINGS), 0)?.activityInfo?.packageName
        g.applier.supportExtraPackages = setOfNotNull(settingsPkg)
        runCatching { g.applier.applyLockTask(g.policy()) }
    }

    fun end(ctx: Context) {
        val g = ctx.graph
        g.store.supportUntil = 0
        g.applier.supportExtraPackages = emptySet()
        runCatching { g.applier.applyLockTask(g.policy()) }
        ctx.startActivity(Intent(ctx, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP))
    }
}
