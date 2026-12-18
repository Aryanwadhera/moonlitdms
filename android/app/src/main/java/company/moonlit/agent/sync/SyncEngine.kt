package company.moonlit.agent.sync

import android.content.Context
import android.content.Intent
import company.moonlit.agent.commands.AppInstaller
import company.moonlit.agent.commands.Command
import company.moonlit.agent.commands.CommandProcessor
import company.moonlit.agent.commands.DeviceCommandExecutor
import company.moonlit.agent.commands.ExecutedLog
import company.moonlit.agent.commands.Installs
import company.moonlit.agent.commands.SelfUpdateAck
import company.moonlit.agent.graph
import company.moonlit.agent.kiosk.HomeActivity
import company.moonlit.agent.kiosk.KioskAction
import company.moonlit.agent.kiosk.KioskApp
import company.moonlit.agent.kiosk.KioskSetup
import company.moonlit.agent.kiosk.KioskUpdate
import company.moonlit.agent.kiosk.SessionLogic
import company.moonlit.agent.kiosk.SetupStatus
import company.moonlit.agent.kiosk.SupportSession
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import company.moonlit.agent.policy.AppLockdownRunner
import company.moonlit.agent.policy.Policy
import company.moonlit.agent.wifi.WifiLogic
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
    private val lockdown get() = g.lockdown

    private val queue = Channel<Command>(Channel.UNLIMITED)
    private val inFlight = ConcurrentHashMap.newKeySet<String>()
    private val policyMutex = Mutex()
    private val appsMutex = Mutex()
    private val kioskMutex = Mutex()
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
        // Install progress rides along while an install is pending and once after it ends.
        val install = Installs.telemetry.forHeartbeat()
        if (install != null) telemetry.put("install", install.toJson())
        // Local audit of a support session, sent once.
        // A full unlock is reported on every heartbeat while it lasts (`full: true`, no timer); the pending entry still
        // covers one that ended before the next heartbeat.
        val pendingSupport = store.pendingSupportSession
        val sessionNow = if (store.fullSession) SessionLogic.fullTelemetry(store.supportStartedAt, store.supportCodeId, store.supportCodeLabel).toString() else pendingSupport
        if (sessionNow != null) runCatching { telemetry.put("supportSession", JSONObject(sessionNow)) }
        val res = g.client.heartbeat(telemetry)
        Installs.telemetry.markSent(install)
        if (pendingSupport != null && store.pendingSupportSession == pendingSupport) store.pendingSupportSession = null
        store.lastHeartbeatAt = System.currentTimeMillis()
        LiveState.update(res.liveUntil, serverNow())
        // Anything queued while offline goes out now that a heartbeat got through.
        runCatching { g.help.flush() }
        if (!store.revoked) enqueue(res.commands)
        val v = res.policyVersion
        // A missing support PIN verifier also triggers a (rate-limited) policy refetch, e.g. right after an app update.
        // C3: a kiosk version from the server that differs from what is installed also triggers a refetch.
        val kioskPkg = policy?.kiosk?.pkg
        val kioskDiffers = kioskPkg != null && installedVersion(kioskPkg) != null &&
            KioskUpdate.needsRefetch(installedVersion(kioskPkg), res.kioskAppVersionCode, KioskApp.parse(store.kioskAppJson), kioskPkg)
        val needPolicy = (v != null && v != store.policyVersionApplied) || store.supportCodesJson == null || !store.fullUnlockKnown || kioskDiffers
        if (needPolicy && now - lastPolicyAttempt > POLICY_RETRY_MS) {
            runCatching { syncPolicy(force = false) }
            if (kioskDiffers) KioskSetup.wake.trySend(Unit)
        } else if (now - lastAppCheck > APP_CHECK_MS) {
            policy?.let { runCatching { ensureRequiredApps(it) } }
        }
    }

    /**
     * The agent updating itself replaces this process, so `update_app` never gets to ack. [DeviceCommandExecutor] stores
     * the command id and target versionCode before committing; on the next start the installed version tells the result.
     */
    suspend fun ackPendingSelfUpdate() {
        val raw = store.pendingSelfUpdate ?: return
        val o = runCatching { JSONObject(raw) }.getOrNull()
        val id = o?.optString("commandId").orEmpty()
        if (o == null || id.isEmpty()) {
            store.pendingSelfUpdate = null
            return
        }
        val outcome = SelfUpdateAck.decide(installedVersion(ctx.packageName), o.optLong("versionCode", Long.MAX_VALUE))
        val result = if (outcome.status == "done") JSONObject().put("versionCode", installedVersion(ctx.packageName) ?: 0L) else null
        var accepted = false
        for (i in 0 until 3) {
            accepted = runCatching { g.client.ack(id, outcome.status, result, outcome.error).accepted }.getOrDefault(false)
            if (accepted) break
            kotlinx.coroutines.delay(2_000)
        }
        // Record it so a redelivered command is never run again; unacked entries are re-acked by the command processor.
        ExecutedLog(store.kvStore).put(ExecutedLog.Entry(id, outcome.status, result?.toString(), outcome.error, accepted))
        store.pendingSelfUpdate = null
    }

    suspend fun poll() {
        if (store.revoked) return // revoked agents never fetch commands
        val r = g.client.commandsWithLive()
        LiveState.update(r.liveUntil, serverNow())
        enqueue(r.commands)
    }

    /** The tablet clock corrected by the offset learned from server responses; `liveUntil` is on the server clock. */
    private fun serverNow(): Long = System.currentTimeMillis() + store.serverOffsetMs

    /** Re-runs the app lockdown (a package was added, or the app-check cycle). Never throws. */
    suspend fun enforceApps() {
        runCatching { lockdown.run(g.policy()) }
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
        // Store Wi-Fi networks and the support contact ride along. Passwords go straight into the system config.
        store.supportEmail = fetched.supportEmail
        store.supportPhone = fetched.supportPhone
        // Identity for the Passport managed config (the register response only gives the id on a fresh enrollment).
        fetched.deviceId?.let { store.moonlitDeviceId = it }
        fetched.deviceAssetTag?.let { store.assetTag = it }
        fetched.deviceSerial?.let { store.deviceSerial = it }
        g.wifi.apply(WifiLogic.parse(fetched.wifiNetworks))
        val json = fetched.policy
        // The support PIN verifier rides along with the policy. No supportPin (or an unusable one) disables the support exit.
        // `supportPins` (device PIN plus store exit codes) wins; its absence falls back to the legacy single `supportPin`.
        store.supportCodesJson = company.moonlit.agent.kiosk.SupportCodes.normalizedJson(fetched.supportPins, fetched.supportPin)
        store.supportPinJson = null
        store.kioskAppJson = fetched.kioskApp?.toJson()?.toString()
        // Full unlock rides along with the policy. A policy that no longer has it ends an open full session.
        store.fullUnlockEnabled = fetched.fullUnlock
        if (!fetched.fullUnlock && store.fullSession) withContext(Dispatchers.Main) { SupportSession.end(ctx) }
        val newPolicy = Policy.parse(json)
        val old = g.policy()
        // Writes only when the values changed (hash), so this is cheap on every sync.
        runCatching { g.passportConfig.apply(newPolicy) }
        if (!force && version == store.policyVersionApplied && store.policyVersion == version) return@withLock newPolicy
        store.policyJson = json.toString()
        store.policyVersion = version
        newPolicy.heartbeatSeconds?.let { store.heartbeatSeconds = it }
        newPolicy.pollSeconds?.let { store.pollSeconds = it }
        g.applier.apply(newPolicy, version)
        store.catalogPackages = store.catalogPackages + listOfNotNull(newPolicy.kiosk?.pkg)
        runCatching { lockdown.run(newPolicy) }
        if (old?.kiosk != newPolicy.kiosk) {
            ctx.startActivity(HomeActivity.relaunchIntent(ctx))
        }
        runCatching { ensureRequiredApps(newPolicy) }
        newPolicy
    }

    fun installedVersion(pkg: String): Long? =
        runCatching { ctx.packageManager.getPackageInfo(pkg, 0).longVersionCode }.getOrNull()

    /**
     * Makes sure the kiosk app (`policy.kiosk.package`) is installed and at the catalog's stable version (`kioskApp`),
     * through the same verified catalog download as every other app (SHA-256 and signing cert, then a silent
     * PackageInstaller install). Updates [KioskSetup.status] for the Setup screen. Returns true when nothing more is
     * needed, false when still waiting for the catalog; throws on a failed fetch or install (the caller backs off).
     */
    suspend fun ensureKioskApp(): Boolean = kioskMutex.withLock {
        // The demo profile has no kiosk in its policy: there is nothing to install and nothing to wait for.
        if (g.policy()?.isOpenHome == true) return@withLock true
        var pkg = g.policy()?.kiosk?.pkg
        var action = if (pkg == null) KioskAction.WAIT_CATALOG else KioskUpdate.decide(installedVersion(pkg), KioskApp.parse(store.kioskAppJson), pkg)
        if (action == KioskAction.WAIT_CATALOG) {
            KioskSetup.status = SetupStatus.WaitingCatalog
            syncPolicy(force = pkg == null)
            pkg = g.policy()?.kiosk?.pkg
            action = if (pkg == null) KioskAction.WAIT_CATALOG else KioskUpdate.decide(installedVersion(pkg), KioskApp.parse(store.kioskAppJson), pkg)
        }
        if (action == KioskAction.NONE) return@withLock true
        if (action == KioskAction.WAIT_CATALOG || pkg == null) return@withLock false
        val target = requireNotNull(KioskApp.parse(store.kioskAppJson))
        val release = g.client.appRelease(target.appId, target.versionCode)
        if (release.packageName != pkg) throw IllegalStateException("package name mismatch")
        store.catalogPackages = store.catalogPackages + release.packageName
        KioskSetup.status = SetupStatus.Downloading(null)
        val result = installer.install(release, object : AppInstaller.Progress {
            override fun onDownload(pct: Int?) {
                KioskSetup.status = SetupStatus.Downloading(pct)
            }

            override fun onInstalling() {
                KioskSetup.status = SetupStatus.Installing
            }

            override fun onNeedsUserAction() {
                KioskSetup.status = SetupStatus.NeedsConfirmation
            }
        })
        result.getOrElse { throw it }
        store.catalogPackages = store.catalogPackages + release.packageName
        KioskSetup.status = SetupStatus.WaitingCatalog
        // The app is there now: write its managed config again (an install can reset application restrictions).
        runCatching { g.passportConfig.apply(g.policy(), force = true) }
        // A new or updated kiosk app: send Home straight to it (not to the Device panel).
        runCatching { ctx.startActivity(HomeActivity.relaunchIntent(ctx)) }
        true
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
        runCatching { lockdown.run(policy) }
    }

    companion object {
        const val LOST_LOCATION_INTERVAL_MS = 5 * 60_000L
        const val POLICY_RETRY_MS = 5 * 60_000L
        const val APP_CHECK_MS = 15 * 60_000L
    }
}
