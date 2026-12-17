package company.moonlit.agent.sync

import android.content.Context
import android.content.Intent
import company.moonlit.agent.commands.AppInstaller
import company.moonlit.agent.commands.Command
import company.moonlit.agent.commands.CommandProcessor
import company.moonlit.agent.commands.DeviceCommandExecutor
import company.moonlit.agent.commands.ExecutedLog
import company.moonlit.agent.graph
import company.moonlit.agent.kiosk.HomeActivity
import company.moonlit.agent.policy.Policy
import company.moonlit.agent.setup.EnrollGate
import company.moonlit.agent.setup.Enroller
import company.moonlit.agent.telemetry.Collector
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.ConcurrentHashMap

/** Heartbeat, command polling, policy sync and required-app reconciliation. The service just schedules calls into this. */
class SyncEngine(private val ctx: Context) {
    private val g = ctx.graph
    private val store = g.store
    private val collector = Collector(ctx, store)
    private val installer = AppInstaller(ctx)
    private val executor = DeviceCommandExecutor(ctx, this, installer)
    private val processor = CommandProcessor(ExecutedLog(store.kvStore), g.client, executor)

    private val queue = Channel<Command>(Channel.UNLIMITED)
    private val inFlight = ConcurrentHashMap.newKeySet<String>()
    private val policyMutex = Mutex()
    private val appsMutex = Mutex()
    @Volatile private var lastPolicyAttempt = 0L
    @Volatile private var lastAppCheck = 0L

    /**
     * Registers using extras stashed at provisioning (the only trusted channel). Returns true when the device is
     * enrolled. A device that already has an agentDeviceId is only re-enrolled after AGENT_REVOKED.
     */
    suspend fun ensureEnrolled(): Boolean {
        val url = store.pendingDmsUrl
        val token = store.pendingEnrollToken
        if (url == null || token == null) return store.isEnrolled
        if (!EnrollGate.allowed(store.isRegistered, store.revoked, supportSessionActive = false, viaProvisioning = true)) {
            // Stale or unexpected extras on a healthy registered device: drop them, never re-enroll.
            store.pendingEnrollToken = null
            store.pendingDmsUrl = null
            return store.isEnrolled
        }
        try {
            Enroller.enroll(ctx, url, token, viaProvisioning = true)
            return true
        } catch (e: Exception) {
            if (Enroller.isPermanent(e)) {
                // The one-time token is spent or invalid. Drop it and wait for a manual enrollment.
                store.pendingEnrollToken = null
                store.recordError("enroll.rejected")
            } else {
                store.recordError("enroll.transient")
            }
            throw e
        }
    }

    suspend fun heartbeat() {
        val policy = g.policy()
        val now = System.currentTimeMillis()
        val lostDue = store.lostMode && now - store.lastLostLocationAt >= LOST_LOCATION_INTERVAL_MS
        val includeLocation = policy?.reportLocation == true || lostDue
        if (lostDue) store.lastLostLocationAt = now
        val telemetry = collector.collect(policy, includeLocation)
        val res = g.client.heartbeat(telemetry)
        store.lastHeartbeatAt = System.currentTimeMillis()
        if (!store.revoked) enqueue(res.commands)
        val v = res.policyVersion
        // A missing support PIN verifier also triggers a (rate-limited) policy refetch, e.g. right after an app update.
        val needPolicy = (v != null && v != store.policyVersionApplied) || store.supportPinJson == null
        if (needPolicy && now - lastPolicyAttempt > POLICY_RETRY_MS) {
            runCatching { syncPolicy(force = false) }
        } else if (now - lastAppCheck > APP_CHECK_MS) {
            policy?.let { runCatching { ensureRequiredApps(it) } }
        }
    }

    suspend fun poll() {
        if (store.revoked) return // revoked agents never fetch commands
        enqueue(g.client.commands())
    }

    private fun enqueue(cmds: List<Command>) {
        for (c in cmds.sortedBy { it.issuedAt }) {
            if (inFlight.add(c.id)) queue.trySend(c)
        }
    }

    /** Runs forever: executes queued commands one at a time. Heartbeats are never blocked behind a long install. */
    suspend fun commandWorker() {
        for (c in queue) {
            try {
                processor.process(c)
            } finally {
                inFlight.remove(c.id)
            }
        }
    }

    suspend fun syncPolicy(force: Boolean): Policy? = policyMutex.withLock {
        lastPolicyAttempt = System.currentTimeMillis()
        val fetched = g.client.policy()
        val version = fetched.version
        val json = fetched.policy
        // The support PIN verifier rides along with the policy. No supportPin (or an unusable one) disables the support exit.
        store.supportPinJson = fetched.supportPin?.takeIf { company.moonlit.agent.kiosk.SupportPin.parse(it) != null }?.toString()
        val newPolicy = Policy.parse(json)
        val old = g.policy()
        if (!force && version == store.policyVersionApplied && store.policyVersion == version) return@withLock newPolicy
        store.policyJson = json.toString()
        store.policyVersion = version
        newPolicy.heartbeatSeconds?.let { store.heartbeatSeconds = it }
        newPolicy.pollSeconds?.let { store.pollSeconds = it }
        g.applier.apply(newPolicy, version)
        store.catalogPackages = store.catalogPackages + listOfNotNull(newPolicy.kiosk?.pkg)
        if (old?.kiosk != newPolicy.kiosk) {
            ctx.startActivity(Intent(ctx, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP))
        }
        runCatching { ensureRequiredApps(newPolicy) }
        newPolicy
    }

    /** Installs or updates every policy `requiredApps` entry that is missing or older than minVersionCode. */
    suspend fun ensureRequiredApps(policy: Policy) = appsMutex.withLock {
        lastAppCheck = System.currentTimeMillis()
        for (req in policy.requiredApps) {
            if (req.minVersionCode <= 0) continue
            try {
                val release = g.client.appRelease(req.appId, req.minVersionCode)
                store.catalogPackages = store.catalogPackages + release.packageName
                val installed = runCatching { ctx.packageManager.getPackageInfo(release.packageName, 0).longVersionCode }.getOrNull()
                if (installed == null || installed < req.minVersionCode) {
                    installer.install(release).onFailure { store.recordError("app.install_failed") }
                }
            } catch (e: company.moonlit.agent.net.UnauthorizedException) {
                throw e
            } catch (e: Exception) {
                store.recordError("app.required_failed")
            }
        }
    }

    companion object {
        const val LOST_LOCATION_INTERVAL_MS = 5 * 60_000L
        const val POLICY_RETRY_MS = 5 * 60_000L
        const val APP_CHECK_MS = 15 * 60_000L
    }
}
