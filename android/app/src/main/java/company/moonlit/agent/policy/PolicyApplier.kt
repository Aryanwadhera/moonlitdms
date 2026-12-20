package company.moonlit.agent.policy

import android.app.admin.DevicePolicyManager
import android.app.admin.SystemUpdatePolicy
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.provider.Settings
import company.moonlit.agent.admin.Dpm
import company.moonlit.agent.kiosk.HomeActivity
import company.moonlit.agent.kiosk.FullUnlockRestrictions
import company.moonlit.agent.kiosk.Relock
import company.moonlit.agent.kiosk.SessionLogic
import company.moonlit.agent.util.AgentStore

/** Lock-task allowlist rules. Pure, unit-tested. */
object LockTaskAllowlist {
    /** System packages that may need to show UI during an install (Play Protect, package installer, permissions). */
    val INSTALL_UI_PACKAGES = listOf(
        "com.android.vending",
        "com.google.android.gms",
        "com.google.android.packageinstaller",
        "com.android.packageinstaller",
        "com.android.permissioncontroller",
    )

    /** The policy allowlist, plus (during an install) the install UI packages that are installed. No duplicates, stable order. */
    fun build(base: List<String>, installWindowOpen: Boolean, isInstalled: (String) -> Boolean): List<String> {
        val out = LinkedHashSet(base)
        if (installWindowOpen) INSTALL_UI_PACKAGES.filter(isInstalled).forEach(out::add)
        return out.toList()
    }
}

/**
 * Applies a [Policy] through DevicePolicyManager (docs/AGENT.md section 7). Every setter is idempotent,
 * so calling [apply] repeatedly with the same policy is safe. Each step is isolated: one failing step
 * records an error code and the rest still run.
 */
class PolicyApplier(private val ctx: Context, private val store: AgentStore) {
    private val d = Dpm(ctx)
    private val dpm get() = d.dpm
    private val admin get() = d.admin

    class Report(val errors: List<String>) {
        val ok: Boolean get() = errors.isEmpty()
    }

    /** True while a support session is open: lock task is off and the status bar is usable. */
    private fun supportActive(): Boolean = SessionLogic.unlocked(store.fullSession, store.supportUntil, System.currentTimeMillis())

    /**
     * Re-applies the parts of policy a session changes: the lock-task allowlist, the status bar and (full unlock lifts two,
     * relock puts them back) the user restrictions. Every step is isolated.
     */
    fun applySupportState(policy: Policy?) {
        applyLockTask(policy)
        if (policy != null && d.isOwner) {
            runCatching { dpm.setStatusBarDisabled(admin, policy.statusBarDisabled && !supportActive()) }
            runCatching { applyRestrictions(policy) }
        }
    }

    fun apply(policy: Policy, version: Long): Report {
        if (!d.isOwner) return Report(listOf("not_device_owner"))
        val errors = ArrayList<String>()
        fun step(name: String, block: () -> Unit) {
            try {
                block()
            } catch (t: Throwable) {
                errors.add(name)
                store.recordError("policy.$name")
            }
        }

        step("lock_task") { applyLockTask(policy) }
        step("restrictions") { applyRestrictions(policy) }
        step("keyguard") { dpm.setKeyguardDisabled(admin, policy.keyguardDisabled) }
        step("status_bar") { dpm.setStatusBarDisabled(admin, policy.statusBarDisabled && !supportActive()) }
        step("system_update") { applySystemUpdate(policy.systemUpdate) }
        step("stay_on") {
            dpm.setGlobalSetting(admin, Settings.Global.STAY_ON_WHILE_PLUGGED_IN, if (policy.stayOnWhilePluggedIn) "7" else "0")
        }
        step("home") { if (store.fullSession) useStockHome() else setPreferredHome() }
        step("uninstall_block") { dpm.setUninstallBlocked(admin, ctx.packageName, true) }
        step("permissions") { grantKioskPermissions(policy.kiosk?.pkg) }
        step("self_permissions") { d.grantSelfPermissions() }
        step("location") { if (policy.reportLocation && android.os.Build.VERSION.SDK_INT >= 30) dpm.setLocationEnabled(admin, true) }

        // Cosmetic: a wallpaper problem must never keep the policy "unapplied" (it would refetch every few minutes).
        try {
            applyWallpaper(policy, version)
        } catch (t: Throwable) {
            store.recordError("policy.wallpaper")
        }

        if (errors.isEmpty()) store.policyVersionApplied = version
        return Report(errors)
    }

    /** Sets the generated Moonlit wallpaper once per policy version. */
    private fun applyWallpaper(policy: Policy, version: Long) {
        if (!WallpaperLayout.shouldApply(policy.moonlitWallpaper, store.wallpaperAppliedVersion, version)) return
        MoonlitWallpaper.set(ctx)
        store.wallpaperAppliedVersion = version
    }

    /** Number of installs in flight; while above zero the install UI packages are on the lock-task allowlist. */
    @Volatile private var installWindows = 0

    private fun isInstalled(pkg: String): Boolean =
        runCatching { ctx.packageManager.getPackageInfo(pkg, 0) }.isSuccess

    /** Opens the install window (reference counted). Never throws. */
    @Synchronized
    fun openInstallWindow(policy: Policy?) {
        installWindows++
        if (d.isOwner) runCatching { applyLockTask(policy) }
    }

    /** Closes one install window and restores the policy allowlist exactly once the last one is closed. Never throws. */
    @Synchronized
    fun closeInstallWindow(policy: Policy?) {
        if (installWindows > 0) installWindows--
        if (d.isOwner) runCatching { applyLockTask(policy) }
    }

    /** On service start: no install is in flight, so drop any leftover install packages and re-apply the policy allowlist. */
    @Synchronized
    fun reconcileLockTask(policy: Policy?) {
        installWindows = 0
        if (d.isOwner) runCatching { applyLockTask(policy) }
    }

    fun applyLockTask(policy: Policy?) {
        // During a support session the allowlist is emptied, which ends lock task so staff can reach Settings.
        // Restrictions are untouched. Ending the session re-applies the real allowlist.
        val base = ArrayList<String>()
        if (!supportActive()) {
            base.add(ctx.packageName)
            policy?.kiosk?.pkg?.let(base::add)
            // Every app in the Moonlit drawer opens in lock task too (agent >= 1.6.0). Settings and Play never do.
            base.addAll(company.moonlit.agent.kiosk.Launcher.moonlitPackages(ctx, policy, store))
        }
        val pkgs = LockTaskAllowlist.build(base, installWindows > 0 && !supportActive(), ::isInstalled)
        dpm.setLockTaskPackages(admin, pkgs.toTypedArray())
        // No HOME and no OVERVIEW (agent >= 1.6.4): Android's swipe-up / Home / recents gestures do nothing while locked, so the
        // launcher's recents ("No recent items") never opens. The agent's bottom-edge strip handles a swipe up itself
        // (see EdgeSwipe). Notifications and global actions stay off.
        var features = DevicePolicyManager.LOCK_TASK_FEATURE_NONE
        if (policy?.statusBarDisabled == false) features = features or DevicePolicyManager.LOCK_TASK_FEATURE_SYSTEM_INFO
        dpm.setLockTaskFeatures(admin, features)
    }

    private fun applyRestrictions(policy: Policy) {
        val mapped = RestrictionMapper.map(policy.restrictions)
        mapped.unknown.forEach { store.recordError("policy.unknown_restriction") }
        // Full unlock lifts no_modify_accounts / no_install_apps for its duration; ending it puts them back (the next call has full = false).
        val want = FullUnlockRestrictions.effective(mapped.valid.toSet(), store.fullSession)
        val previously = store.appliedRestrictions
        // Clear only what this agent applied before and the new policy no longer lists.
        for (k in previously - want) dpm.clearUserRestriction(admin, k)
        for (k in want) dpm.addUserRestriction(admin, k)
        store.appliedRestrictions = want
    }

    private fun applySystemUpdate(su: SystemUpdate?) {
        val p = when (su?.type) {
            "windowed" -> SystemUpdatePolicy.createWindowedInstallPolicy(su.startMinutes, su.endMinutes)
            "postpone" -> SystemUpdatePolicy.createPostponeInstallPolicy()
            "automatic" -> SystemUpdatePolicy.createAutomaticInstallPolicy()
            else -> null
        }
        dpm.setSystemUpdatePolicy(admin, p)
    }

    /** Idempotent: re-asserts the agent as the persistent preferred HOME (called on every relock). */
    fun reassertHome() {
        if (Relock.shouldReassertHome(supportActive(), d.isOwner)) setPreferredHome()
    }

    private fun homeFilter() = IntentFilter(Intent.ACTION_MAIN).apply {
        addCategory(Intent.CATEGORY_HOME)
        addCategory(Intent.CATEGORY_DEFAULT)
    }

    private fun setPreferredHome() {
        // Drop the stock launcher preference a full unlock set, first, so only one persistent HOME exists.
        store.stockHomePkg?.let { pkg ->
            runCatching { dpm.clearPackagePersistentPreferredActivities(admin, pkg) }
            store.stockHomePkg = null
        }
        dpm.addPersistentPreferredActivity(admin, homeFilter(), android.content.ComponentName(ctx, HomeActivity::class.java))
    }

    /**
     * Full unlock: the tablet's own launcher becomes the preferred HOME, so Home is the real Android home screen. Relock
     * ([reassertHome]) and every policy apply outside a session put the agent back. Does nothing when there is no stock
     * launcher (the agent's app grid stays Home).
     */
    fun useStockHome() {
        if (!d.isOwner || !store.fullSession) return
        val stock = company.moonlit.agent.kiosk.Launcher.stockHome(ctx) ?: return
        runCatching { dpm.setPackagesSuspended(admin, arrayOf(stock.packageName), false) }
        dpm.clearPackagePersistentPreferredActivities(admin, ctx.packageName)
        store.stockHomePkg = stock.packageName
        dpm.addPersistentPreferredActivity(admin, homeFilter(), stock)
    }

    @Suppress("DEPRECATION")
    private fun grantKioskPermissions(pkg: String?) {
        if (pkg == null) return
        val info = try {
            ctx.packageManager.getPackageInfo(pkg, PackageManager.GET_PERMISSIONS)
        } catch (e: PackageManager.NameNotFoundException) {
            return
        }
        for (p in info.requestedPermissions.orEmpty()) d.grant(pkg, p)
    }

    /**
     * Release: undo everything this agent enforces so the tablet is a normal device again.
     * Called before clearDeviceOwnerApp.
     */
    fun clearAll() {
        runCatching { RestrictionMapper.ALL_KEYS.forEach { dpm.clearUserRestriction(admin, it) } }
        runCatching { dpm.setKeyguardDisabled(admin, false) }
        runCatching { dpm.setStatusBarDisabled(admin, false) }
        runCatching { dpm.setSystemUpdatePolicy(admin, null) }
        runCatching { dpm.setGlobalSetting(admin, Settings.Global.STAY_ON_WHILE_PLUGGED_IN, "0") }
        runCatching { dpm.clearPackagePersistentPreferredActivities(admin, ctx.packageName) }
        runCatching { store.stockHomePkg?.let { dpm.clearPackagePersistentPreferredActivities(admin, it) }; store.stockHomePkg = null }
        // Unhide what the assistant block hid (only those).
        runCatching {
            for (pkg in store.hiddenAssistantPackages) dpm.setApplicationHidden(admin, pkg, false)
            store.hiddenAssistantPackages = emptySet()
        }
        // Give back every notification permission this agent denied (only those).
        runCatching {
            for (pkg in store.notifDeniedPackages) {
                dpm.setPermissionGrantState(admin, pkg, android.Manifest.permission.POST_NOTIFICATIONS, DevicePolicyManager.PERMISSION_GRANT_STATE_DEFAULT)
            }
            store.notifDeniedPackages = emptySet()
        }
        runCatching { dpm.setUninstallBlocked(admin, ctx.packageName, false) }
        runCatching { dpm.setLockTaskPackages(admin, emptyArray()) }
        // Give back every app this agent suspended (only those).
        runCatching {
            val mine = store.suspendedPackages
            if (mine.isNotEmpty()) dpm.setPackagesSuspended(admin, mine.toTypedArray(), false)
            store.suspendedPackages = emptySet()
        }
    }
}
