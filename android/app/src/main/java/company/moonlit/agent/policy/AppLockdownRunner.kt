package company.moonlit.agent.policy

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.provider.Settings
import company.moonlit.agent.admin.Dpm
import company.moonlit.agent.commands.AppInstaller
import company.moonlit.agent.util.AgentStore
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Enforces the `apps` policy with DevicePolicyManager. Never logs or records package lists (only short error codes).
 * Safe to call at any time and from several triggers (policy apply, PACKAGE_ADDED, the app-check cycle): runs are serialized.
 */
class AppLockdownRunner(private val ctx: Context, private val store: AgentStore, private val installer: AppInstaller) {
    private val d = Dpm(ctx)
    private val mutex = Mutex()

    suspend fun run(policy: Policy?) = mutex.withLock {
        if (!d.isOwner) return@withLock
        try {
            val pm = ctx.packageManager
            val keep = keepSet(ctx, store, policy)
            val candidates = launchable(pm)
            val previous = store.suspendedPackages
            val plan = AppLockdown.plan(
                AppLockdown.effectiveApps(policy?.apps, store.fullUnlockEnabled), candidates, keep, previous, { isInstalled(pm, it) }, ctx.packageName,
                fullActive = store.fullSession,
            )
            if (plan == AppLockdown.Plan.NONE && previous.isEmpty()) return@withLock

            var failedSuspend = emptySet<String>()
            var failedUnsuspend = emptySet<String>()
            if (plan.toUnsuspend.isNotEmpty()) {
                failedUnsuspend = runCatching { d.dpm.setPackagesSuspended(d.admin, plan.toUnsuspend.toTypedArray(), false).toSet() }
                    .getOrElse { store.recordError("apps.unsuspend_failed"); plan.toUnsuspend }
            }
            if (plan.toSuspend.isNotEmpty()) {
                failedSuspend = runCatching { d.dpm.setPackagesSuspended(d.admin, plan.toSuspend.toTypedArray(), true).toSet() }
                    .getOrElse { store.recordError("apps.suspend_failed"); plan.toSuspend }
                // Some system packages refuse to be suspended; that is expected, so it is not an error.
            }
            val uninstalled = HashSet<String>()
            for (pkg in plan.toUninstall) {
                // Re-check right before removing: a catalog install may have been recorded while we were working.
                if (pkg in store.catalogPackages || pkg == ctx.packageName || pkg == policy?.kiosk?.pkg) continue
                // A full unlock may have started (or the policy gained fullUnlock) while this run was working: never remove then.
                if (!AppLockdown.uninstallAllowed(true, store.fullUnlockEnabled, store.fullSession)) continue
                installer.uninstall(pkg).fold({ uninstalled.add(pkg) }, { store.recordError("apps.uninstall_failed") })
            }
            store.suspendedPackages = AppLockdown.trackedAfter(previous, plan, failedSuspend, failedUnsuspend, uninstalled)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (t: Throwable) {
            store.recordError("apps.lockdown_failed")
        }
    }

    private fun launchable(pm: PackageManager): List<AppLockdown.Candidate> {
        val q = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val infos = runCatching { pm.queryIntentActivities(q, 0) }.getOrDefault(emptyList())
        return infos.map { it.activityInfo.applicationInfo }.distinctBy { it.packageName }.map {
            val system = it.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0
            AppLockdown.Candidate(it.packageName, system)
        }
    }

    private fun isInstalled(pm: PackageManager, pkg: String) = runCatching { pm.getPackageInfo(pkg, 0) }.isSuccess

    companion object {
        const val SETTINGS_PACKAGE = "com.android.settings"

        /** The packages the lockdown never touches (see [AppLockdown.keepSet]). */
        fun keepSet(ctx: Context, store: AgentStore, policy: Policy?): Set<String> = AppLockdown.keepSet(
            allow = policy?.apps?.allow.orEmpty(),
            catalog = store.catalogPackages,
            own = ctx.packageName,
            kiosk = policy?.kiosk?.pkg,
            settings = SETTINGS_PACKAGE,
            ime = defaultImePackage(ctx),
        )

        private fun defaultImePackage(ctx: Context): String? =
            runCatching { Settings.Secure.getString(ctx.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD) }.getOrNull()
                ?.let { ComponentName.unflattenFromString(it)?.packageName }
    }
}
