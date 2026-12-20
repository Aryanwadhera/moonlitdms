package company.moonlit.agent.policy

/**
 * Pure rules for the `apps` policy (docs/AGENT.md "App lockdown"). No Android types, so it is unit-tested on the JVM.
 *
 * allowlist: every launchable package that is not in the keep set is suspended (never hidden, so Google Play services and
 * WebView keep updating). removeUnlisted additionally uninstalls non-system third-party apps outside the keep set.
 * The agent only ever unsuspends packages it suspended itself.
 */
object AppLockdown {
    /** A launchable package. [isSystem] is FLAG_SYSTEM or FLAG_UPDATED_SYSTEM_APP. */
    data class Candidate(val pkg: String, val isSystem: Boolean)

    data class Plan(
        val toSuspend: Set<String>,
        val toUnsuspend: Set<String>,
        val toUninstall: Set<String>,
    ) {
        companion object {
            val NONE = Plan(emptySet(), emptySet(), emptySet())
        }
    }

    /** Packages that are never suspended or removed: policy allow, catalog apps, the agent, the kiosk, Settings and the keyboard. */
    fun keepSet(
        allow: Collection<String>,
        catalog: Collection<String>,
        own: String,
        kiosk: String?,
        settings: String,
        ime: String?,
        navigation: Collection<String> = emptyList(),
    ): Set<String> {
        val out = LinkedHashSet<String>()
        out.addAll(allow)
        // The tablet's own launcher and the recents component run the swipe-up / Home gestures, even while the agent is
        // Home. Suspending them leaves a black screen after every gesture, so they are always kept (never in the drawer).
        out.addAll(navigation)
        out.addAll(catalog)
        out.add(own)
        kiosk?.let(out::add)
        out.add(settings)
        ime?.let(out::add)
        out.removeAll { it.isBlank() }
        return out
    }

    /**
     * The `apps` policy as enforced. A device whose policy has `fullUnlock` never uninstalls apps (the founder installs
     * Play apps during a full unlock; relock suspends them instead), so `removeUnlisted` is off for it.
     */
    fun effectiveApps(apps: AppsPolicy?, fullUnlockEnabled: Boolean): AppsPolicy? =
        if (apps != null && fullUnlockEnabled && apps.removeUnlisted) apps.copy(removeUnlisted = false) else apps

    /** The uninstall guard: a package is removed only when removeUnlisted is on, the device is not full-unlock enabled and no full session is open. */
    fun uninstallAllowed(removeUnlisted: Boolean, fullUnlockEnabled: Boolean, fullActive: Boolean): Boolean =
        removeUnlisted && !fullUnlockEnabled && !fullActive

    /**
     * What to change now. [previouslySuspended] is what the agent suspended earlier (kept in the Store). [installed] says
     * whether a package is still installed, so a package that is gone is only dropped from tracking, not unsuspended.
     */
    fun plan(
        apps: AppsPolicy?,
        launchable: Collection<Candidate>,
        keep: Set<String>,
        previouslySuspended: Set<String>,
        installed: (String) -> Boolean,
        ownPackage: String,
        fullActive: Boolean = false,
    ): Plan {
        require(ownPackage in keep) { "keep set must contain the agent" }
        // Full unlock: release everything the agent suspended, enforce nothing, uninstall nothing.
        if (fullActive) return Plan(emptySet(), previouslySuspended.filter(installed).toSet(), emptySet())
        if (apps == null || !apps.isAllowlist) {
            // Open: release exactly what we suspended and nothing else.
            return Plan(emptySet(), previouslySuspended.filter(installed).toSet(), emptySet())
        }
        // An empty launcher query means the query itself failed; never act on it.
        if (launchable.isEmpty()) return Plan.NONE
        val outside = launchable.filter { it.pkg !in keep && it.pkg != ownPackage }
        val uninstall = if (apps.removeUnlisted) outside.filter { !it.isSystem }.map { it.pkg }.toSet() else emptySet()
        val suspend = outside.map { it.pkg }.toSet() - uninstall
        val unsuspend = (previouslySuspended - suspend).filter(installed).toSet()
        return Plan(suspend, unsuspend, uninstall)
    }

    /** The tracked set after the plan ran: what stays suspended, minus failures to suspend, plus failures to unsuspend. */
    fun trackedAfter(
        previous: Set<String>,
        plan: Plan,
        failedToSuspend: Set<String>,
        failedToUnsuspend: Set<String>,
        uninstalled: Set<String>,
    ): Set<String> = ((previous - plan.toUnsuspend) + (plan.toSuspend - failedToSuspend) + failedToUnsuspend) - uninstalled
}
