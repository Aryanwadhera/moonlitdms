package company.moonlit.agent.kiosk

/*
 * Pure decision logic for the Moonlit launcher (agent >= 1.6.0): the app drawer that is Home on a locked tablet, pinning
 * one app in, the stock Android home during a full unlock, and the notification lockdown. No Android types here, so it is
 * unit-tested on the JVM.
 */

object DrawerLogic {
    /** Never shown in the drawer and never added to the lock-task allowlist through it: they would be a way out. */
    val NEVER_IN_DRAWER: Set<String> = setOf("com.android.settings", "com.android.vending")

    /**
     * The Moonlit apps a locked tablet may open: the kiosk app, every catalog app the agent installed, and the policy's
     * `apps.allow`. The agent itself, Settings, Play and [exclude] (the keyboard) are left out.
     */
    fun moonlitPackages(kiosk: String?, catalog: Collection<String>, allow: Collection<String>, own: String, exclude: Collection<String> = emptyList()): Set<String> {
        val out = LinkedHashSet<String>()
        kiosk?.let(out::add)
        out.addAll(catalog)
        out.addAll(allow)
        out.remove(own)
        out.removeAll(NEVER_IN_DRAWER)
        out.removeAll(exclude.toSet())
        out.removeAll { it.isBlank() }
        return out
    }

    /** The drawer tiles: launchable, not suspended, in [moonlit]. The kiosk app comes first, the rest by label. */
    fun select(launchable: List<AppEntry>, moonlit: Set<String>, kiosk: String?, isSuspended: (String) -> Boolean = { false }): List<AppEntry> =
        launchable.filter { it.pkg in moonlit && !isSuspended(it.pkg) }
            .map { it.copy(label = it.label.ifBlank { it.pkg }) }
            .distinctBy { it.pkg }
            .sortedWith(compareBy({ it.pkg != kiosk }, { it.label.lowercase() }, { it.pkg }))

    /** The pinned app, if it is still installed and still one of the tablet's Moonlit apps. Anything else means "not pinned". */
    fun effectivePinned(pinned: String?, moonlit: Set<String>, isInstalled: (String) -> Boolean): String? =
        pinned?.takeIf { it.isNotBlank() && it in moonlit && isInstalled(it) }

    /** Grid columns for [n] tiles: one row when it fits, never more than [max] per row. */
    fun columns(n: Int, max: Int = 4): Int = n.coerceIn(1, max)
}

/** Picks the tablet's own (stock) launcher for the full unlock Home. */
object StockHomeLogic {
    data class Candidate(val pkg: String, val cls: String, val isSystem: Boolean, val priority: Int)

    /** HOME activities that are never "the real home": Settings' FallbackHome, setup wizards, the agent. */
    private val NOT_A_HOME = setOf("com.android.settings", "com.android.provision", "com.google.android.setupwizard")

    fun pick(candidates: List<Candidate>, own: String): Candidate? =
        candidates.filter { it.pkg != own && it.pkg !in NOT_A_HOME && !it.pkg.contains("setupwizard") }
            .sortedWith(compareBy({ !it.isSystem }, { -it.priority }, { it.pkg }))
            .firstOrNull()
}

/**
 * The notification lockdown (Android 13+): on a locked-down tablet every app outside the Moonlit set loses
 * POST_NOTIFICATIONS, so nothing but Moonlit can post. It is off on a tablet whose policy has `fullUnlock` (the demo
 * unit), where the founder signs in to Google and uses YouTube. Only packages this agent denied are ever restored.
 */
object NotificationLockdown {
    /** Core packages that are never touched: the system UI, the permission and install flows, the agent's own host. */
    val PROTECTED: Set<String> = setOf(
        "android", "com.android.systemui", "com.android.settings", "com.android.permissioncontroller",
        "com.google.android.permissioncontroller", "com.android.packageinstaller", "com.google.android.packageinstaller",
        "com.android.phone", "com.android.shell",
    )

    data class Plan(val deny: Set<String>, val restore: Set<String>)

    /** Active on a tablet with an app allowlist and no full unlock. */
    fun active(allowlist: Boolean, fullUnlockEnabled: Boolean, fullSession: Boolean): Boolean = allowlist && !fullUnlockEnabled && !fullSession

    /**
     * [requesting] are installed app packages that request POST_NOTIFICATIONS (core uids already left out). [previous] is
     * what the agent denied before. When inactive, everything it denied is restored.
     */
    fun plan(active: Boolean, requesting: Set<String>, keep: Set<String>, previous: Set<String>): Plan {
        if (!active) return Plan(emptySet(), previous)
        val deny = requesting.filter { it !in keep && it !in PROTECTED }.toSet()
        // Restore what is now kept (a new Moonlit app or an allowed app); a package that is gone just drops out.
        val restore = previous.filter { it in requesting && it !in deny }.toSet()
        return Plan(deny, restore)
    }
}

/** "just now", "2 min ago", "3 h ago", "4 days ago", "never". */
object TimeAgo {
    fun format(atMs: Long, nowMs: Long): String {
        if (atMs <= 0) return "never"
        val s = ((nowMs - atMs) / 1000).coerceAtLeast(0)
        return when {
            s < 60 -> "just now"
            s < 3600 -> "${s / 60} min ago"
            s < 86_400 -> "${s / 3600} h ago"
            s < 2 * 86_400 -> "1 day ago"
            else -> "${s / 86_400} days ago"
        }
    }
}

/** Health of one connection on the device page. */
enum class Health { GOOD, WARN, BAD }

object DevicePageLogic {
    /** Moonlit (the server link): good within 10 minutes of the last check-in, a warning within a day, bad after or when revoked. */
    fun moonlitHealth(lastSyncAt: Long, nowMs: Long, revoked: Boolean, enrolled: Boolean): Health = when {
        !enrolled || revoked -> Health.BAD
        lastSyncAt > 0 && nowMs - lastSyncAt <= 10 * 60_000L -> Health.GOOD
        lastSyncAt > 0 && nowMs - lastSyncAt <= 24 * 3_600_000L -> Health.WARN
        else -> Health.BAD
    }

    /** Wi-Fi bars 0..4 from RSSI (dBm), the same scale Android uses for 5 levels. */
    fun bars(rssi: Int?): Int {
        if (rssi == null) return 0
        return ((rssi + 100) * 4 / 45).coerceIn(0, 4)
    }
}

/**
 * The assistant block (agent >= 1.6.1): the power-button double press (and long press) opens the voice assistant, which
 * on these tablets is Gemini inside the Google app, asking staff to sign in. The agent hides those packages on every
 * managed tablet, full unlock included, so the gesture does nothing. Only packages this agent hid are ever unhidden
 * (on release).
 */
object AssistantBlock {
    val PACKAGES: List<String> = listOf(
        "com.google.android.apps.bard", // Gemini
        "com.google.android.googlequicksearchbox", // Google app (hosts the Gemini/Assistant overlay)
        "com.google.android.apps.googleassistant", // Assistant shortcut
        "com.google.android.apps.mediahome.launcher", // Entertainment Space (agent >= 1.6.3)
    )

    /** What to hide now: every listed package that is installed and not hidden by us yet, never a Moonlit app. */
    fun toHide(installed: (String) -> Boolean, alreadyHidden: Set<String>, keep: Set<String>): List<String> =
        PACKAGES.filter { it !in alreadyHidden && it !in keep && installed(it) }
}

/**
 * Store Lock exits (agent >= 1.6.4). While locked, Android's Home and Overview gestures are off (no LOCK_TASK_FEATURE_HOME),
 * so a swipe up does nothing by itself. The agent draws its own strip along the bottom edge: a swipe up from an app opens
 * "Leave Store Lock" (switch to another allowed app with no code; leaving Store Lock needs a code). On the agent's own
 * screens (the drawer, the code screen) the swipe does nothing.
 */
object EdgeSwipe {
    /** Bottom strip height (dp): thin, so it covers almost nothing of the app. */
    const val STRIP_DP = 16
    /** How far up (dp) the finger must travel. */
    const val DISTANCE_DP = 40

    /** [dy] is the movement since the finger went down (negative is up), in px; [distance] the threshold in px. */
    fun isSwipeUp(dx: Float, dy: Float, distance: Float): Boolean = -dy >= distance && -dy > Math.abs(dx)

    /** Whether a swipe opens "Leave Store Lock": only while locked, with an app (not an agent screen) in front. */
    fun shouldOpen(locked: Boolean, agentScreenVisible: Boolean, lost: Boolean): Boolean = locked && !agentScreenVisible && !lost

    /**
     * On Home: an app that was open is no longer in front and nobody entered a code (Back out of the app, or it closed).
     * Ask for the code (with the app switcher) instead of showing the drawer. The agent's own "go back" intents clear
     * [frontPkg] first, so they still land on the drawer.
     */
    fun promptOnHome(locked: Boolean, frontPkg: String?, promptOpen: Boolean, pinned: Boolean): Boolean =
        locked && frontPkg != null && !promptOpen && !pinned
}
