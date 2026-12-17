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
import company.moonlit.agent.util.AgentStore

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

    /** Extra lock-task packages granted only while a support session is open (e.g. Settings). */
    @Volatile var supportExtraPackages: Set<String> = emptySet()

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
        step("status_bar") { dpm.setStatusBarDisabled(admin, policy.statusBarDisabled) }
        step("system_update") { applySystemUpdate(policy.systemUpdate) }
        step("stay_on") {
            dpm.setGlobalSetting(admin, Settings.Global.STAY_ON_WHILE_PLUGGED_IN, if (policy.stayOnWhilePluggedIn) "7" else "0")
        }
        step("home") { setPreferredHome() }
        step("uninstall_block") { dpm.setUninstallBlocked(admin, ctx.packageName, true) }
        step("permissions") { grantKioskPermissions(policy.kiosk?.pkg) }
        step("self_permissions") { d.grantSelfPermissions() }
        step("location") { if (policy.reportLocation && android.os.Build.VERSION.SDK_INT >= 30) dpm.setLocationEnabled(admin, true) }

        if (errors.isEmpty()) store.policyVersionApplied = version
        return Report(errors)
    }

    fun applyLockTask(policy: Policy?) {
        val pkgs = LinkedHashSet<String>()
        pkgs.add(ctx.packageName)
        policy?.kiosk?.pkg?.let(pkgs::add)
        pkgs.addAll(supportExtraPackages)
        dpm.setLockTaskPackages(admin, pkgs.toTypedArray())
        val features = if (policy?.statusBarDisabled == false) {
            DevicePolicyManager.LOCK_TASK_FEATURE_SYSTEM_INFO or DevicePolicyManager.LOCK_TASK_FEATURE_NOTIFICATIONS
        } else {
            DevicePolicyManager.LOCK_TASK_FEATURE_NONE
        }
        dpm.setLockTaskFeatures(admin, features)
    }

    private fun applyRestrictions(policy: Policy) {
        val mapped = RestrictionMapper.map(policy.restrictions)
        mapped.unknown.forEach { store.recordError("policy.unknown_restriction") }
        val want = mapped.valid.toSet()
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

    private fun setPreferredHome() {
        val f = IntentFilter(Intent.ACTION_MAIN).apply {
            addCategory(Intent.CATEGORY_HOME)
            addCategory(Intent.CATEGORY_DEFAULT)
        }
        dpm.addPersistentPreferredActivity(admin, f, android.content.ComponentName(ctx, HomeActivity::class.java))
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
        runCatching { dpm.setUninstallBlocked(admin, ctx.packageName, false) }
        runCatching { dpm.setLockTaskPackages(admin, emptyArray()) }
    }
}
