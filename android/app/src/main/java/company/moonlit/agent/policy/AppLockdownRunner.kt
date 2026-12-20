package company.moonlit.agent.policy

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.provider.Settings
import company.moonlit.agent.admin.Dpm
import company.moonlit.agent.commands.AppInstaller
import company.moonlit.agent.kiosk.NotificationLockdown as NotificationLockdownRules
import company.moonlit.agent.kiosk.AssistantBlock as AssistantBlockRules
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
            runApps(policy)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (t: Throwable) {
            store.recordError("apps.lockdown_failed")
        }
        try {
            runAssistantBlock(policy)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (t: Throwable) {
            store.recordError("apps.assistant_failed")
        }
        // Separate from the suspension so one failing never skips the other.
        try {
            runNotifications(policy)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (t: Throwable) {
            store.recordError("apps.notifications_failed")
        }
    }

    private suspend fun runApps(policy: Policy?) {
        kotlin.run {
            val pm = ctx.packageManager
            val keep = keepSet(ctx, store, policy)
            val candidates = launchable(pm)
            val previous = store.suspendedPackages
            val plan = AppLockdown.plan(
                AppLockdown.effectiveApps(policy?.apps, store.fullUnlockEnabled), candidates, keep, previous, { isInstalled(pm, it) }, ctx.packageName,
                fullActive = store.fullSession,
            )
            if (plan == AppLockdown.Plan.NONE && previous.isEmpty()) return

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
        }
    }

    /** Hides Gemini and the Google app so the power-button assistant gesture does nothing (see [AssistantBlockRules]). */
    private fun runAssistantBlock(policy: Policy?) {
        val pm = ctx.packageManager
        val hidden = HashSet(store.hiddenAssistantPackages)
        // Re-assert what we hid (an OTA or a Play update can bring a package back).
        for (pkg in hidden.toList()) {
            if (!isInstalledAny(pm, pkg)) { hidden.remove(pkg); continue }
            runCatching { if (!d.dpm.isApplicationHidden(d.admin, pkg)) d.dpm.setApplicationHidden(d.admin, pkg, true) }
        }
        val keep = setOf(ctx.packageName) + store.catalogPackages + listOfNotNull(policy?.kiosk?.pkg)
        for (pkg in AssistantBlockRules.toHide({ isInstalled(pm, it) }, hidden, keep)) {
            val ok = runCatching { d.dpm.setApplicationHidden(d.admin, pkg, true) }.getOrDefault(false)
            if (ok) hidden.add(pkg) else store.recordError("apps.assistant_hide_failed")
        }
        store.hiddenAssistantPackages = hidden
    }

    /** Installed, hidden or not. */
    private fun isInstalledAny(pm: PackageManager, pkg: String) =
        runCatching { pm.getPackageInfo(pkg, PackageManager.MATCH_UNINSTALLED_PACKAGES) }.isSuccess

    /**
     * The notification lockdown (Android 13+): outside the keep set, apps lose POST_NOTIFICATIONS on a locked-down
     * tablet; everything the agent denied is given back when it no longer applies (full unlock enabled, no allowlist).
     */
    private fun runNotifications(policy: Policy?) {
        if (android.os.Build.VERSION.SDK_INT < 33) return
        val perm = android.Manifest.permission.POST_NOTIFICATIONS
        val active = NotificationLockdownRules.active(policy?.apps?.isAllowlist == true, store.fullUnlockEnabled, store.fullSession)
        val previous = store.notifDeniedPackages
        if (!active && previous.isEmpty()) return
        val pm = ctx.packageManager
        @Suppress("DEPRECATION")
        val requesting = runCatching { pm.getInstalledPackages(PackageManager.GET_PERMISSIONS) }.getOrDefault(emptyList())
            .filter { (it.applicationInfo?.uid ?: 0) >= android.os.Process.FIRST_APPLICATION_UID && it.requestedPermissions?.contains(perm) == true }
            .map { it.packageName }.toSet()
        val plan = NotificationLockdownRules.plan(active, requesting, keepSet(ctx, store, policy), previous)
        val denied = HashSet(previous)
        for (pkg in plan.restore) {
            runCatching { d.dpm.setPermissionGrantState(d.admin, pkg, perm, android.app.admin.DevicePolicyManager.PERMISSION_GRANT_STATE_DEFAULT) }
            denied.remove(pkg)
        }
        for (pkg in plan.deny) {
            if (pkg in denied) continue
            val ok = runCatching { d.dpm.setPermissionGrantState(d.admin, pkg, perm, android.app.admin.DevicePolicyManager.PERMISSION_GRANT_STATE_DENIED) }.getOrDefault(false)
            if (ok) denied.add(pkg)
        }
        // A package that was uninstalled drops out of tracking.
        store.notifDeniedPackages = denied.filter { it in requesting }.toSet()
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
            navigation = navigationPackages(ctx),
        )

        /**
         * Packages the system navigation needs: the recents component (`config_recentsComponentName`, normally the stock
         * launcher, which owns the gesture navigation) and every system HOME app except the agent and Settings' FallbackHome.
         */
        fun navigationPackages(ctx: Context): Set<String> {
            val out = LinkedHashSet<String>()
            runCatching {
                val res = android.content.res.Resources.getSystem()
                val id = res.getIdentifier("config_recentsComponentName", "string", "android")
                if (id != 0) ComponentName.unflattenFromString(res.getString(id))?.packageName?.let(out::add)
            }
            runCatching {
                val q = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
                for (ri in ctx.packageManager.queryIntentActivities(q, PackageManager.MATCH_DISABLED_COMPONENTS)) {
                    val ai = ri.activityInfo.applicationInfo
                    val system = ai.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0
                    if (system) out.add(ri.activityInfo.packageName)
                }
            }
            out.remove(ctx.packageName)
            out.remove(SETTINGS_PACKAGE)
            out.add("com.android.systemui")
            return out
        }

        fun defaultImePackage(ctx: Context): String? =
            runCatching { Settings.Secure.getString(ctx.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD) }.getOrNull()
                ?.let { ComponentName.unflattenFromString(it)?.packageName }
    }
}
