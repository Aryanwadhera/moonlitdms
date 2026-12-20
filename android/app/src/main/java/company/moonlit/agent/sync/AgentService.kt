package company.moonlit.agent.sync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.BroadcastReceiver
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.BatteryManager
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import company.moonlit.agent.R
import company.moonlit.agent.commands.rethrowIfScopeCancelled
import company.moonlit.agent.graph
import company.moonlit.agent.kiosk.BannerGate
import company.moonlit.agent.kiosk.BannerSpec
import company.moonlit.agent.kiosk.CornerOverlay
import company.moonlit.agent.kiosk.Brand
import company.moonlit.agent.kiosk.KioskState
import company.moonlit.agent.kiosk.IssueScreenLogic
import company.moonlit.agent.kiosk.IssueScreenState
import company.moonlit.agent.kiosk.KioskMonitor
import company.moonlit.agent.kiosk.LowBattery
import company.moonlit.agent.net.ConnState
import company.moonlit.agent.net.Connectivity
import company.moonlit.agent.kiosk.KioskSetup
import company.moonlit.agent.kiosk.SetupErrors
import company.moonlit.agent.kiosk.SetupStatus
import company.moonlit.agent.kiosk.SessionLogic
import company.moonlit.agent.kiosk.SupportSession
import company.moonlit.agent.kiosk.SwitcherController
import company.moonlit.agent.net.UnauthorizedException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/** Exponential backoff with jitter. */
class Backoff(private val baseMs: Long = 5_000, private val maxMs: Long = 5 * 60_000L) {
    private var attempt = 0
    fun next(): Long {
        val exp = minOf(maxMs, baseMs shl minOf(attempt, 10))
        attempt++
        return exp / 2 + Random.nextLong(exp / 2 + 1)
    }

    fun reset() {
        attempt = 0
    }
}

/**
 * Foreground service (type specialUse, minimal notification) that keeps the device synced:
 * heartbeat every heartbeatSeconds, command polling every pollSeconds while the screen is on or charging.
 * START_STICKY plus a WorkManager watchdog bring it back after process death.
 */
class AgentService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val pollWake = Channel<Unit>(Channel.CONFLATED)
    private val appsWake = Channel<Unit>(Channel.CONFLATED)
    private var main: Job? = null
    private var overlay: CornerOverlay? = null
    private var packageReceiver: BroadcastReceiver? = null
    private var netListener: ((company.moonlit.agent.net.NetSnapshot) -> Unit)? = null
    private var wasOnline = true
    private val kioskMonitor by lazy { KioskMonitor(this, graph.store) }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        scheduleWatchdog(this)
        graph.network.start()
        // Live mode starting wakes the sleeping loops so they switch to the fast intervals at once.
        LiveState.onStart = {
            wake.trySend(Unit)
            pollWake.trySend(Unit)
        }
        // Coming back online: sync right away (heartbeat, queued help requests, kiosk install retry).
        val l: (company.moonlit.agent.net.NetSnapshot) -> Unit = { snap ->
            val online = snap.state == ConnState.ONLINE
            if (online && !wasOnline) {
                wake.trySend(Unit)
                pollWake.trySend(Unit)
                KioskSetup.wake.trySend(Unit)
            }
            wasOnline = online
        }
        netListener = l
        graph.network.addListener(l)
        // A package was added: re-run the app lockdown (a new app outside the allowlist is suspended or removed).
        val r = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                appsWake.trySend(Unit)
            }
        }
        packageReceiver = r
        androidx.core.content.ContextCompat.registerReceiver(
            this, r,
            IntentFilter(Intent.ACTION_PACKAGE_ADDED).apply { addDataScheme("package") },
            androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED,
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startInForeground()
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_SYNC) wake.trySend(Unit)
        if (main?.isActive != true) main = scope.launch { run() }
        return START_STICKY
    }

    private fun startInForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Moonlit Agent", NotificationManager.IMPORTANCE_MIN))
        val n: Notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("Moonlit Agent")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()
        ServiceCompat.startForeground(this, NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    }

    private suspend fun run() {
        val g = graph
        val store = g.store
        val engine = SyncEngine(applicationContext)

        // 1. Enrollment (provisioning leaves the token in the store; EnrollActivity can also do it).
        val enrollBackoff = Backoff()
        // Also covers re-enrollment: after AGENT_REVOKED, fresh provisioning extras may arrive (see EnrollGate).
        while (scope.isActive && (!store.isEnrolled || store.pendingEnrollToken != null)) {
            if (store.pendingEnrollToken != null) {
                try {
                    engine.ensureEnrolled()
                } catch (e: Exception) {
                    delay(enrollBackoff.next())
                }
            } else {
                delay(5_000)
            }
        }

        g.dpm.grantSelfPermissions()
        // No install can be in flight in a fresh process: drop any install UI packages left on the lock-task allowlist.
        g.applier.reconcileLockTask(g.policy())
        // A restart (or a reboot that ended a full unlock) re-asserts the lockdown at once, not at the next sync.
        runCatching { engine.enforceApps() }
        runCatching { g.passportConfig.apply(g.policy()) }
        engine.ackPendingSelfUpdate()
        scope.launch { engine.commandWorker() }
        scope.launch { housekeeping() }
        scope.launch { pollLoop(engine) }
        scope.launch { kioskLoop(engine) }
        scope.launch { appsLoop(engine) }
        scope.launch { bannerLoop() }
        heartbeatLoop(engine)
    }

    private suspend fun heartbeatLoop(engine: SyncEngine) {
        val store = graph.store
        val backoff = Backoff()
        val auth = AuthRetry(jitter = { it / 2 + Random.nextLong(it / 2 + 1) })
        while (scope.isActive) {
            var waitMs: Long
            try {
                engine.heartbeat()
                backoff.reset()
                auth.onSuccess()
                waitMs = LiveMode.heartbeatWaitMs(store.heartbeatSeconds, LiveState.liveUntil, serverNow(store))
            } catch (e: UnauthorizedException) {
                // Never leaves management: the kiosk and the last applied policy stay in force. A transient 401
                // backs off (clock already resynced by the client) forever; AGENT_REVOKED parks us at 6 h.
                Log.w(TAG, "heartbeat 401 (${e.code ?: "no code"})")
                store.recordError(if (e.revoked) "agent.revoked" else "auth.transient")
                waitMs = auth.onUnauthorized(e.revoked)
            } catch (e: Exception) {
                Log.w(TAG, "heartbeat failed: ${e.javaClass.simpleName}")
                store.recordError("heartbeat.failed")
                waitMs = backoff.next()
            }
            // A sync request (sync_now, support screen) cuts the wait short.
            withTimeoutOrNull(waitMs) { wake.receive() }
        }
    }

    private suspend fun pollLoop(engine: SyncEngine) {
        val store = graph.store
        val backoff = Backoff(baseMs = 3_000, maxMs = 60_000)
        val auth = AuthRetry(jitter = { it / 2 + Random.nextLong(it / 2 + 1) })
        while (scope.isActive) {
            var waitMs = LiveMode.pollWaitMs(store.pollSeconds, LiveState.liveUntil, serverNow(store))
            if (store.revoked) {
                // Revoked: stop polling commands entirely. The heartbeat loop retries every 6 h and clears the flag.
                delay(REVOKED_POLL_IDLE_MS)
                continue
            }
            if (LiveMode.shouldPoll(screenOnOrCharging(), LiveState.liveUntil, serverNow(store))) {
                try {
                    engine.poll()
                    backoff.reset()
                    auth.onSuccess()
                    // The poll itself may have switched live mode on or off.
                    waitMs = LiveMode.pollWaitMs(store.pollSeconds, LiveState.liveUntil, serverNow(store))
                } catch (e: UnauthorizedException) {
                    waitMs = auth.onUnauthorized(e.revoked)
                } catch (e: Exception) {
                    waitMs = backoff.next()
                }
            }
            withTimeoutOrNull(waitMs) { pollWake.receive() }
        }
    }

    /**
     * Installs and updates the kiosk app on its own, retrying with backoff, so the tablet never sits on an error page.
     * Wakes immediately on a retry tap or when a heartbeat sees a new kiosk version.
     */
    private suspend fun kioskLoop(engine: SyncEngine) {
        val backoff = Backoff(baseMs = 5_000, maxMs = 2 * 60_000L)
        while (scope.isActive) {
            var waitMs: Long
            try {
                if (engine.ensureKioskApp()) {
                    backoff.reset()
                    waitMs = KIOSK_CHECK_MS
                } else {
                    waitMs = backoff.next()
                }
            } catch (e: Throwable) {
                // Only a cancelled service scope ends this loop. A timeout (also a CancellationException) or any other
                // failure is an ordinary failed attempt: show it on the Setup screen and keep retrying with backoff.
                if (e is kotlinx.coroutines.CancellationException) e.rethrowIfScopeCancelled()
                waitMs = backoff.next()
                graph.store.recordError("kiosk.install_failed")
                KioskSetup.status = SetupStatus.Failed(SetupErrors.code(e), System.currentTimeMillis() + waitMs)
            }
            withTimeoutOrNull(waitMs) { KioskSetup.wake.receive() }
        }
    }

    /** Re-runs the app lockdown shortly after a package was added (debounced), and keeps it from running in parallel. */
    private suspend fun appsLoop(engine: SyncEngine) {
        while (scope.isActive) {
            appsWake.receive()
            delay(2_000)
            appsWake.tryReceive()
            engine.enforceApps()
        }
    }

    /**
     * The banner layer over the kiosk app, once a second: "No internet" / "Wi-Fi connected but no internet" after 10 s, then a
     * 3 s "Back online"; a low-battery notice (at or below 15% and not charging) once per 15 minutes.
     */
    private suspend fun bannerLoop() {
        val g = graph
        var problemShown = false
        var backOnlineSince = 0L
        var lowShownAt = 0L
        var lowUntil = 0L
        while (scope.isActive) {
            withContext(Dispatchers.Main) {
                val ov = overlay ?: return@withContext
                val now = System.currentTimeMillis()
                val allowed = BannerGate.allowed(
                    hasKiosk = g.policy()?.kiosk?.pkg != null,
                    lost = g.store.lostMode,
                    unlocked = SupportSession.isActive(applicationContext),
                    agentScreenVisible = KioskState.agentScreenVisible,
                )
                if (!allowed) {
                    problemShown = false
                    backOnlineSince = 0L
                    ov.showBanner(null)
                    return@withContext
                }
                val snap = g.network.snapshot()
                var spec: BannerSpec? = null
                // Passport OS shows its own "Can't reach Passport" screen: hide our offline banner while it does.
                IssueScreenState.load(g.store)
                if (snap.state == ConnState.ONLINE) IssueScreenState.clear(g.store)
                val kioskPkg = g.policy()?.kiosk?.pkg
                val hideForIssue = snap.state != ConnState.ONLINE && IssueScreenLogic.hideBanner(
                    IssueScreenState.showing, IssueScreenState.receivedAt, snap.notOnlineSince, now,
                    IssueScreenState.showing && IssueScreenLogic.isPassport(kioskPkg) && kioskMonitor.isForeground(kioskPkg),
                )
                when (val b = Connectivity.banner(snap.state, snap.notOnlineSince, now, problemShown, backOnlineSince)) {
                    is Connectivity.Banner.Problem -> if (hideForIssue) {
                        problemShown = false
                        backOnlineSince = 0L
                    } else {
                        problemShown = true
                        backOnlineSince = 0L
                        spec = BannerSpec(
                            key = "net:${b.state}:${snap.ssid}",
                            title = Connectivity.title(b.state),
                            subtitle = snap.ssid?.let { "Wi-Fi: $it" } ?: "No Wi-Fi connection",
                            accent = Brand.WARN,
                            actions = listOf("Wi-Fi" to { ov.openWifiPanel() }, "Try again" to { ov.tryAgain() }),
                        )
                    }
                    Connectivity.Banner.BackOnline -> {
                        if (problemShown) {
                            problemShown = false
                            backOnlineSince = now
                        }
                        spec = BannerSpec(key = "net:back", title = "Back online")
                    }
                    Connectivity.Banner.Hidden -> backOnlineSince = 0L
                }
                if (spec == null) {
                    val (level, charging) = batteryState()
                    if (now < lowUntil) {
                        spec = BannerSpec(key = "battery", title = LowBattery.title(level), subtitle = LowBattery.SUBTITLE, accent = Brand.WARN)
                    } else if (LowBattery.shouldShow(level, charging, lowShownAt, now)) {
                        lowShownAt = now
                        lowUntil = now + LowBattery.SHOW_MS
                        spec = BannerSpec(key = "battery", title = LowBattery.title(level), subtitle = LowBattery.SUBTITLE, accent = Brand.WARN)
                    }
                }
                ov.showBanner(spec)
            }
            delay(1_000)
        }
    }

    private fun batteryState(): Pair<Int, Boolean> {
        val i = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return -1 to true
        val level = i.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, 100)
        val status = i.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1)
        val charging = status == android.os.BatteryManager.BATTERY_STATUS_CHARGING || status == android.os.BatteryManager.BATTERY_STATUS_FULL
        return (if (level < 0 || scale <= 0) -1 else level * 100 / scale) to charging
    }

    /** Support-session expiry and the hidden corner-tap overlay. */
    private suspend fun housekeeping() {
        val g = graph
        while (scope.isActive) {
            // Time is up, or the device rebooted since the session started: lock again and relaunch the kiosk.
            val recorded = SessionLogic.recorded(g.store.fullSession, g.store.supportUntil)
            if (recorded) withContext(Dispatchers.Main) { SupportSession.reconcile(applicationContext) }
            withContext(Dispatchers.Main) {
                // The Moonlit switcher exists only during a full unlock (this also removes it if a session ended another way).
                SwitcherController.sync(applicationContext)
                // The 7-tap corner target is for the locked kiosk; it is off during a full unlock.
                val want = g.policy()?.kiosk?.pkg != null && !g.store.lostMode && !g.store.fullSession
                if (want) {
                    if (overlay == null) overlay = CornerOverlay(applicationContext)
                    overlay?.show()
                    // The bottom-edge swipe exists only while locked (Android's own gestures are back during any unlock).
                    if (!SupportSession.isActive(applicationContext)) overlay?.showEdge() else overlay?.hideEdge()
                } else {
                    overlay?.hide()
                }
            }
            delay(if (SessionLogic.recorded(g.store.fullSession, g.store.supportUntil)) 3_000 else 10_000)
        }
    }

    private fun serverNow(store: company.moonlit.agent.util.AgentStore): Long = System.currentTimeMillis() + store.serverOffsetMs

    private fun screenOnOrCharging(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        return pm.isInteractive || bm.isCharging
    }

    override fun onDestroy() {
        netListener?.let { graph.network.removeListener(it) }
        packageReceiver?.let { runCatching { unregisterReceiver(it) } }
        LiveState.onStart = null
        overlay?.hide()
        SwitcherController.hide()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "AgentService"
        private const val CHANNEL = "agent_service"
        private const val NOTIF_ID = 1
        private const val REVOKED_POLL_IDLE_MS = 60_000L
        private const val KIOSK_CHECK_MS = 30_000L
        const val ACTION_SYNC = "company.moonlit.agent.SYNC"
        const val ACTION_STOP = "company.moonlit.agent.STOP"

        fun start(ctx: Context, action: String? = null) {
            try {
                val i = Intent(ctx, AgentService::class.java).setAction(action)
                ctx.startForegroundService(i)
            } catch (e: Exception) {
                // Background-start restrictions; the WorkManager watchdog will retry.
                Log.w(TAG, "could not start service: ${e.javaClass.simpleName}")
            }
        }

        fun requestSync(ctx: Context) = start(ctx, ACTION_SYNC)

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, AgentService::class.java))
        }

        fun scheduleWatchdog(ctx: Context) {
            val req = PeriodicWorkRequestBuilder<WatchdogWorker>(15, TimeUnit.MINUTES).build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork("agent-watchdog", ExistingPeriodicWorkPolicy.KEEP, req)
        }
    }
}
