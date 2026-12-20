package company.moonlit.agent.commands

import android.app.admin.DevicePolicyManager
import android.content.pm.ApplicationInfo
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import company.moonlit.agent.graph
import company.moonlit.agent.kiosk.HomeActivity
import company.moonlit.agent.kiosk.Kiosk
import company.moonlit.agent.kiosk.LostActivity
import company.moonlit.agent.kiosk.MessageActivity
import company.moonlit.agent.kiosk.NoticeController
import company.moonlit.agent.kiosk.Notices
import company.moonlit.agent.kiosk.Relock
import company.moonlit.agent.kiosk.SupportSession
import company.moonlit.agent.kiosk.SupportTiming
import company.moonlit.agent.sync.AgentService
import company.moonlit.agent.sync.SyncEngine
import company.moonlit.agent.telemetry.LocationHelper
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import kotlin.coroutines.resume

/** Implements every command in docs/AGENT.md section 8. */
class DeviceCommandExecutor(
    private val ctx: Context,
    private val engine: SyncEngine,
    private val installer: AppInstaller,
) : CommandExecutor {
    private val g = ctx.graph
    private val dpm get() = g.dpm.dpm
    private val admin get() = g.dpm.admin
    private val location = LocationHelper(ctx)

    override suspend fun execute(cmd: Command): Outcome {
        if (!g.dpm.isOwner) return Outcome.failed("not device owner")
        // Every command except sync_now / refresh_telemetry announces itself on screen first.
        Notices.forCommand(cmd.type, cmd.label, cmd.requestedByName, cmd.params)?.let { NoticeController.show(ctx, it) }
        return when (cmd.type) {
            "sync_now", "refresh_telemetry" -> {
                engine.heartbeat()
                Outcome.done()
            }
            "ring" -> ring(cmd.params.optInt("seconds", 10).coerceIn(1, 60))
            "show_message" -> {
                if (cmd.params.optString("text").isNotBlank()) delay(Notices.LEAD_MS)
                showMessage(cmd.params.optString("text"))
            }
            "locate" -> locate()
            "reboot" -> {
                // "Restarting in 10..." is on screen; reboot when it reaches zero.
                delay(Notices.REBOOT_MS)
                Outcome.done(afterAck = {
                    delay(1500)
                    dpm.reboot(admin)
                })
            }
            "restart_kiosk_app" -> restartKiosk()
            "install_app", "update_app" -> installAppWithNotice(cmd)
            "lock" -> {
                delay(Notices.LEAD_MS)
                dpm.lockNow()
                // A remote lock also relocks the kiosk if staff had unlocked it.
                if (Relock.reasonForCommand(cmd.type) != null) SupportSession.relock(ctx)
                Outcome.done()
            }
            "relock" -> {
                // Ends any unlocked session, timed or full, and returns the tablet to Store Lock. Does nothing when locked.
                delay(Notices.LEAD_MS)
                SupportSession.relock(ctx)
                Outcome.done()
            }
            "start_lost_mode" -> {
                delay(Notices.LEAD_MS)
                startLost(cmd.params)
            }
            "support_session" -> supportSession(cmd.params)
            "stop_lost_mode" -> stopLost()
            "clear_app_data" -> clearAppData(cmd.params.optString("packageName"))
            "uninstall_app" -> uninstallApp(cmd.params.optString("packageName"))
            "reset_unlock_pin", "policy_change" -> {
                // reset_unlock_pin only causes a refetch: the new PIN verifier arrives as `supportPin` with the policy.
                engine.syncPolicy(force = true)
                if (Relock.reasonForCommand(cmd.type) != null) SupportSession.relock(ctx)
                Outcome.done(JSONObject().put("policyVersion", g.store.policyVersionApplied).put("hasPin", g.supportCodes().isNotEmpty()))
            }
            "wipe" -> wipe(cmd)
            "release" -> {
                delay(Notices.SHORT_MS)
                release()
            }
            else -> Outcome.failed("unknown command type: ${cmd.type.take(40)}")
        }
    }

    private suspend fun ring(seconds: Int): Outcome {
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val stream = AudioManager.STREAM_ALARM
        val previous = am.getStreamVolume(stream)
        runCatching { am.setStreamVolume(stream, am.getStreamMaxVolume(stream), 0) }
        val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM) ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
        val mp = MediaPlayer()
        try {
            mp.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            mp.setDataSource(ctx, uri)
            mp.isLooping = true
            mp.prepare()
            mp.start()
            delay(seconds * 1000L)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            return Outcome.failed("ring failed: ${e.javaClass.simpleName}")
        } finally {
            runCatching { mp.stop() }
            mp.release()
            runCatching { am.setStreamVolume(stream, previous, 0) }
        }
        return Outcome.done(JSONObject().put("seconds", seconds))
    }

    private fun showMessage(text: String): Outcome {
        if (text.isBlank()) return Outcome.failed("text required")
        ctx.startActivity(
            Intent(ctx, MessageActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                .putExtra(MessageActivity.EXTRA_TEXT, text.take(300)),
            Kiosk.startOptions(ctx),
        )
        return Outcome.done()
    }

    private suspend fun locate(): Outcome {
        val l = location.best() ?: return Outcome.failed("no location fix available")
        return Outcome.done(JSONObject().put("lat", l.latitude).put("lng", l.longitude).put("accuracyM", l.accuracy.toDouble()))
    }

    private suspend fun restartKiosk(): Outcome {
        val pkg = g.policy()?.kiosk?.pkg ?: return Outcome.failed("no kiosk package in policy")
        // Hiding then unhiding a package force-stops it and ends its lock-task root; HOME then relaunches it in lock task.
        runCatching { (ctx.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager).killBackgroundProcesses(pkg) }
        dpm.setApplicationHidden(admin, pkg, true)
        delay(800)
        dpm.setApplicationHidden(admin, pkg, false)
        delay(500)
        // Not pinned: Home is the drawer, so ask it to open the kiosk app again (pinned, Home opens it anyway).
        ctx.startActivity(HomeActivity.relaunchIntent(ctx).putExtra(HomeActivity.EXTRA_OPEN, pkg))
        return Outcome.done()
    }

    private suspend fun installAppWithNotice(cmd: Command): Outcome {
        val name = Notices.appName(cmd.params)
        val o = installApp(cmd.id, cmd.params)
        // "Installing <app>..." was showing; replace it with the result.
        NoticeController.show(ctx, if (o.ok) Notices.installDone(name, cmd.requestedByName) else Notices.installFailed(name))
        return o
    }

    /** Opens the unlocked session for `params.minutes` (5..240) without a code, labelled "MyMoonlit admin". Restrictions stay on. */
    private fun supportSession(p: JSONObject): Outcome {
        val minutes = SupportTiming.remoteMinutes(p.optInt("minutes", 0)) ?: return Outcome.failed("minutes required (5..240)")
        SupportSession.start(ctx, minutes, "remote", null, SupportTiming.REMOTE_LABEL)
        return Outcome.done(JSONObject().put("minutes", minutes).put("until", g.store.supportUntil))
    }

    private suspend fun installApp(commandId: String, p: JSONObject): Outcome {
        val appId = p.optString("appId")
        val versionCode = p.optLong("versionCode", 0)
        if (appId.isEmpty() || versionCode <= 0) return Outcome.failed("appId and versionCode required")
        // The server only resolves catalog entries; anything else comes back 404 and is refused here.
        val release = g.client.appRelease(appId, versionCode)
        // Updating the agent itself replaces this process, so remember the command to ack on the next start.
        if (release.packageName == ctx.packageName) {
            g.store.pendingSelfUpdate = JSONObject().put("commandId", commandId).put("versionCode", release.versionCode).toString()
        }
        // Known to the app lockdown before the install starts (PACKAGE_ADDED fires mid-install), so a catalog app is never removed.
        g.store.catalogPackages = g.store.catalogPackages + release.packageName
        val r = installer.install(release)
        // Still running: the update did not replace us, so this command is acked normally below.
        if (release.packageName == ctx.packageName) g.store.pendingSelfUpdate = null
        return r.fold(
            onSuccess = {
                g.store.catalogPackages = g.store.catalogPackages + release.packageName
                Outcome.done(JSONObject().put("packageName", release.packageName).put("versionCode", release.versionCode))
            },
            onFailure = { Outcome.failed(it.message ?: "install failed") },
        )
    }

    private suspend fun startLost(p: JSONObject): Outcome {
        val s = g.store
        s.lostMessage = p.optString("message").take(300).ifEmpty { null }
        s.lostPhone = p.optString("phone").take(40).ifEmpty { null }
        s.lostMode = true
        s.lastLostLocationAt = 0 // next heartbeat reports a location, then every 5 minutes
        ctx.startActivity(Intent(ctx, LostActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), Kiosk.lockTaskOptions())
        AgentService.requestSync(ctx)
        return Outcome.done()
    }

    private fun stopLost(): Outcome {
        val s = g.store
        s.lostMode = false
        s.lostMessage = null
        s.lostPhone = null
        ctx.startActivity(HomeActivity.relaunchIntent(ctx))
        return Outcome.done()
    }

    private suspend fun clearAppData(pkg: String): Outcome {
        PackageGuard.refusal(pkg, ctx.packageName, requireNonSystem = false) { isSystemPackage(it) }?.let { return Outcome.failed(it) }
        val ok = withTimeoutOrNull(30_000) {
            suspendCancellableCoroutine<Boolean> { cont ->
                dpm.clearApplicationUserData(admin, pkg, ctx.mainExecutor) { _, success -> if (cont.isActive) cont.resume(success) }
            }
        }
        return if (ok == true) Outcome.done() else Outcome.failed("clear data failed")
    }

    private fun isSystemPackage(pkg: String): Boolean {
        val flags = runCatching { ctx.packageManager.getApplicationInfo(pkg, 0).flags }.getOrNull() ?: return false
        return flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0
    }

    private suspend fun uninstallApp(pkg: String): Outcome {
        PackageGuard.refusal(pkg, ctx.packageName, requireNonSystem = true) { isSystemPackage(it) }?.let { return Outcome.failed(it) }
        return installer.uninstall(pkg).fold({ Outcome.done() }, { Outcome.failed(it.message ?: "uninstall failed") })
    }

    private suspend fun wipe(cmd: Command): Outcome {
        // The 15 second warning is on screen. It only delays: the ack and live-status re-check below still run
        // after it and still gate wipeData, so a command cancelled or expired meanwhile is never executed.
        delay(Notices.WIPE_MS)
        // The server must know we are about to wipe, because after this we go silent. Do not wipe unless it does.
        // It must also come back with a server status that is still live: a command cancelled or expired in the
        // meantime must never reach wipeData.
        var confirmed = false
        for (i in 0 until 3) {
            val r = g.client.ack(cmd.id, "running", null, null)
            if (r.aborted) {
                NoticeController.dismiss()
                return Outcome.failed("command ${r.status} on the server; not wiping")
            }
            if (r.confirmsRunning) {
                confirmed = true
                break
            }
            delay(2000)
        }
        if (!confirmed) {
            NoticeController.dismiss()
            return Outcome.failed("server did not confirm running before wipe; not wiping")
        }
        var flags = 0 // WIPE_RESET_PROTECTION_DATA stays off by default
        if (cmd.params.optBoolean("wipeExternal", false)) flags = flags or DevicePolicyManager.WIPE_EXTERNAL_STORAGE
        if (cmd.params.optBoolean("wipeResetProtection", false)) flags = flags or DevicePolicyManager.WIPE_RESET_PROTECTION_DATA
        dpm.wipeData(flags)
        // Normally never reached.
        return Outcome.done()
    }

    /** release: clear restrictions, stop lock task, clearDeviceOwnerApp, then (after the ack) uninstall ourselves. */
    private fun release(): Outcome {
        g.applier.clearAll() // also empties the lock-task allowlist, which ends lock task
        dpm.clearDeviceOwnerApp(ctx.packageName)
        return Outcome.done(afterAck = {
            g.store.clearAll()
            g.store.lostMode = false
            g.key.delete()
            // We are no longer device owner, so the system asks the user to confirm the uninstall.
            // Run it outside the service scope, which AgentService.stop() cancels.
            kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO).launch { installer.uninstall(ctx.packageName) }
            AgentService.stop(ctx)
        })
    }
}

/** Validates package names for clear_app_data / uninstall_app (params.packageName). */
object PackageGuard {
    private val NAME = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")

    /** Returns a refusal reason, or null when the operation may proceed. */
    fun refusal(pkg: String, selfPackage: String, requireNonSystem: Boolean, isSystem: (String) -> Boolean): String? {
        if (pkg.isEmpty()) return "packageName required"
        if (pkg.length > 255 || !NAME.matches(pkg)) return "invalid packageName"
        if (pkg == selfPackage) return "refusing to touch the agent itself"
        if (requireNonSystem && isSystem(pkg)) return "refusing to uninstall a system package"
        return null
    }
}
