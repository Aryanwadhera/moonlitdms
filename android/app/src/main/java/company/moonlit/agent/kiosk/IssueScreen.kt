package company.moonlit.agent.kiosk

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import company.moonlit.agent.graph
import company.moonlit.agent.policy.PassportConfig
import company.moonlit.agent.util.AgentStore

/** Pure rules for hiding the offline banner while Passport OS shows its own "Can't reach Passport" screen. Unit-tested. */
object IssueScreenLogic {
    const val ACTION = "co.passportos.counter.action.ISSUE_SCREEN"
    const val EXTRA_SHOWING = "showing"

    /** A `showing=true` hides the banner for at most this long. */
    const val MAX_AGE_MS = 10 * 60_000L

    /**
     * Whether to hide the connectivity banner now.
     * [showing]/[receivedAt]: the last broadcast (receivedAt 0 = none). [notOnlineSince]: when the current network problem
     * began (0 = online). Hidden only when all of these hold: the last value is true, it is fresh, a Passport package is the
     * foreground kiosk app, and it arrived after the network went down. A `true` from before the outage (an older Passport
     * build never sends a new one) does not hide: the banner shows as before once the network has been down 10 s.
     */
    fun hideBanner(showing: Boolean, receivedAt: Long, notOnlineSince: Long, nowMs: Long, passportForeground: Boolean): Boolean =
        showing && receivedAt > 0 && nowMs - receivedAt in 0..MAX_AGE_MS && passportForeground &&
            notOnlineSince > 0 && receivedAt >= notOnlineSince

    /**
     * Whether to record a broadcast. `showing=true` needs a Passport package in the foreground. `showing=false` is always
     * accepted: it can only bring the banner back, which is the default behaviour.
     */
    fun accept(showing: Boolean, passportForeground: Boolean): Boolean = !showing || passportForeground

    fun isPassport(pkg: String?): Boolean = pkg != null && pkg in PassportConfig.PASSPORT_PACKAGES
}

/** Last `showing` value and when it arrived: in memory, and in [AgentStore] so a restarted service keeps it. */
object IssueScreenState {
    @Volatile var showing: Boolean = false
        private set
    @Volatile var receivedAt: Long = 0L
        private set
    @Volatile private var loaded = false

    @Synchronized
    fun load(store: AgentStore) {
        if (loaded) return
        loaded = true
        showing = store.issueShowing
        receivedAt = store.issueAt
    }

    @Synchronized
    fun set(store: AgentStore, value: Boolean, now: Long) {
        loaded = true
        showing = value
        receivedAt = now
        store.issueShowing = value
        store.issueAt = now
    }

    @Synchronized
    fun clear(store: AgentStore) {
        if (!showing && receivedAt == 0L) return
        loaded = true
        showing = false
        receivedAt = 0L
        store.issueShowing = false
        store.issueAt = 0L
    }
}

/**
 * Receives `co.passportos.counter.action.ISSUE_SCREEN` (extra `showing`: boolean) from Passport OS.
 * Before API 34 the sender of a broadcast cannot be verified. Anyone could send it, so a `true` is only recorded while a
 * Passport package is the foreground kiosk app. A rogue sender can at worst hide the offline banner, which is acceptable.
 */
class IssueScreenReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != IssueScreenLogic.ACTION || !intent.hasExtra(IssueScreenLogic.EXTRA_SHOWING)) return
        val showing = intent.getBooleanExtra(IssueScreenLogic.EXTRA_SHOWING, false)
        val g = context.applicationContext.graph
        val kioskPkg = g.policy()?.kiosk?.pkg
        val fg = IssueScreenLogic.isPassport(kioskPkg) && KioskMonitor(context, g.store).isForeground(kioskPkg)
        if (!IssueScreenLogic.accept(showing, fg)) return
        IssueScreenState.set(g.store, showing, System.currentTimeMillis())
    }
}
