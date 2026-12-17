package company.moonlit.agent.commands

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build
import company.moonlit.agent.graph
import company.moonlit.agent.identity.B64
import company.moonlit.agent.net.AppRelease
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

/** Pure helpers for verifying a downloaded APK; unit-tested. */
object ApkVerify {
    fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

    fun sha256Hex(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { ins ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = ins.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return hex(md.digest())
    }

    /** Catalog fingerprints may be hex (with or without colons) or base64/base64url; compare on raw bytes. */
    fun fingerprintEquals(expected: String, actualDigest: ByteArray): Boolean {
        val e = expected.trim()
        val asHex = e.replace(":", "")
        val expectedBytes: ByteArray? = if (asHex.length == 64 && asHex.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }) {
            ByteArray(32) { i -> asHex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
        } else {
            runCatching { B64.decode(e.replace('+', '-').replace('/', '_').trimEnd('=')) }.getOrNull()
        }
        return expectedBytes != null && MessageDigest.isEqual(expectedBytes, actualDigest)
    }
}

/** Download, verify (SHA-256 and signing cert), then silently install via PackageInstaller. */
class AppInstaller(private val ctx: Context) {

    /** Reports install progress for on-screen status. The percentage is null when the server sent no content length. */
    interface Progress {
        fun onDownload(pct: Int?) {}
        fun onInstalling() {}
        fun onNeedsUserAction() {}
    }

    /**
     * While an install runs, the system packages that may show UI (Play Protect, the package installer, permission
     * controller) are added to the lock-task allowlist, then the allowlist is restored in `finally`.
     * Install telemetry follows the install through its states.
     */
    suspend fun install(release: AppRelease, progress: Progress? = null): Result<Unit> {
        val g = ctx.graph
        Installs.telemetry.begin(release.packageName, release.versionCode)
        g.applier.openInstallWindow(g.policy())
        val result: Result<Unit>
        try {
            result = doInstall(release, progress)
        } catch (e: kotlinx.coroutines.CancellationException) {
            // Real cancellation only (a timeout never reaches here, see commit): record it and let it propagate.
            Installs.telemetry.update(InstallState.FAILED, code = "cancelled")
            throw e
        } finally {
            g.applier.closeInstallWindow(g.policy())
        }
        result.fold(
            onSuccess = { Installs.telemetry.update(InstallState.INSTALLED) },
            onFailure = { e ->
                val code = if (e is InstallFailure) e.code else company.moonlit.agent.kiosk.SetupErrors.code(e)
                Installs.telemetry.update(InstallState.FAILED, code = code, message = (e as? InstallFailure)?.message)
            },
        )
        return result
    }

    private suspend fun doInstall(release: AppRelease, progress: Progress?): Result<Unit> {
        val dir = File(ctx.cacheDir, "apks").apply { mkdirs() }
        val apk = File(dir, "${release.packageName}-${release.versionCode}.apk")
        try {
            progress?.onDownload(null)
            Installs.telemetry.update(InstallState.DOWNLOADING, pct = null)
            ctx.graph.client.download(release.url, apk) { done, total ->
                val pct = if (total > 0) (done * 100 / total).toInt().coerceIn(0, 100) else null
                Installs.telemetry.update(InstallState.DOWNLOADING, pct = pct)
                progress?.onDownload(pct)
            }
            Installs.telemetry.update(InstallState.VERIFYING)
            val actual = withContext(Dispatchers.IO) { ApkVerify.sha256Hex(apk) }
            if (!actual.equals(release.sha256.trim().lowercase(), ignoreCase = true)) {
                return Result.failure(IllegalStateException("sha256 mismatch"))
            }
            val archive = withContext(Dispatchers.IO) {
                ctx.packageManager.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNING_CERTIFICATES)
            } ?: return Result.failure(IllegalStateException("unparseable apk"))
            if (archive.packageName != release.packageName) {
                return Result.failure(IllegalStateException("package name mismatch"))
            }
            val signers = archive.signingInfo?.let {
                if (it.hasMultipleSigners()) it.apkContentsSigners else it.signingCertificateHistory
            } ?: return Result.failure(IllegalStateException("apk unsigned"))
            val ok = signers.any { sig ->
                ApkVerify.fingerprintEquals(release.signingCertSha256, MessageDigest.getInstance("SHA-256").digest(sig.toByteArray()))
            }
            if (!ok) return Result.failure(IllegalStateException("signing cert mismatch"))
            Installs.telemetry.update(InstallState.INSTALLING)
            progress?.onInstalling()
            return commit(apk, release.packageName, progress)
        } catch (e: kotlinx.coroutines.CancellationException) {
            // A stray timeout inside the pipeline is a failure, not a reason to end the caller's loop.
            e.rethrowIfScopeCancelled()
            return Result.failure(InstallFailure("install_timeout", "timed out"))
        } catch (e: Exception) {
            return Result.failure(e)
        } finally {
            apk.delete()
        }
    }

    private suspend fun commit(apk: File, pkg: String, progress: Progress?, timeoutMs: Long = INSTALL_TIMEOUT_MS): Result<Unit> {
        val installer = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(pkg)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        val waiter = CompletableDeferred<InstallResultReceiver.Result>()
        InstallResultReceiver.waiters[id] = waiter
        InstallResultReceiver.pendingListeners[id] = {
            Installs.telemetry.update(InstallState.NEEDS_USER_ACTION)
            progress?.onNeedsUserAction()
        }
        try {
            installer.openSession(id).use { session ->
                apk.inputStream().use { ins -> session.openWrite("base.apk", 0, apk.length()).use { out -> ins.copyTo(out); session.fsync(out) } }
                session.commit(pendingIntent(id, InstallResultReceiver.ACTION_INSTALL).intentSender)
            }
            // withTimeoutOrNull: a timeout is a null result, never an exception that a CancellationException catch could swallow.
            val r = withTimeoutOrNull(timeoutMs) { waiter.await() }
            if (r == null) {
                runCatching { installer.abandonSession(id) }
                return Result.failure(InstallFailure("install_timeout", "install timed out after ${timeoutMs / 60_000} min"))
            }
            return if (r.status == PackageInstaller.STATUS_SUCCESS) Result.success(Unit)
            else Result.failure(InstallFailure("INSTALL_${r.status}", "install failed: status ${r.status} ${r.message.orEmpty()}".take(InstallReport.MAX_MESSAGE)))
        } catch (e: kotlinx.coroutines.CancellationException) {
            runCatching { installer.abandonSession(id) }
            throw e
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            return Result.failure(e)
        } finally {
            InstallResultReceiver.waiters.remove(id)
            InstallResultReceiver.pendingListeners.remove(id)
        }
    }

    suspend fun uninstall(pkg: String): Result<Unit> {
        val installer = ctx.packageManager.packageInstaller
        val key = pkg.hashCode() and 0x7fffffff
        val waiter = CompletableDeferred<InstallResultReceiver.Result>()
        InstallResultReceiver.waiters[key] = waiter
        return try {
            installer.uninstall(pkg, pendingIntent(key, InstallResultReceiver.ACTION_UNINSTALL).intentSender)
            val r = withTimeoutOrNull(UNINSTALL_TIMEOUT_MS) { waiter.await() }
            when {
                r == null -> Result.failure(InstallFailure("uninstall_timeout", "uninstall timed out"))
                r.status == PackageInstaller.STATUS_SUCCESS -> Result.success(Unit)
                else -> Result.failure(IllegalStateException("uninstall failed: status ${r.status}"))
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        } finally {
            InstallResultReceiver.waiters.remove(key)
        }
    }

    private fun pendingIntent(id: Int, action: String): PendingIntent {
        val intent = Intent(ctx, InstallResultReceiver::class.java).setAction(action).setPackage(ctx.packageName)
            .putExtra(InstallResultReceiver.EXTRA_KEY, id)
        // Must be mutable: the system adds the session status extras to it.
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
        return PendingIntent.getBroadcast(ctx, id, intent, flags)
    }

    companion object {
        /** Large APKs plus Play Protect scanning can take minutes. */
        const val INSTALL_TIMEOUT_MS = 10 * 60_000L
        const val UNINSTALL_TIMEOUT_MS = 2 * 60_000L
    }
}

/** Receives PackageInstaller results and completes the waiting coroutine. */
class InstallResultReceiver : BroadcastReceiver() {
    data class Result(val status: Int, val message: String?)

    override fun onReceive(context: Context, intent: Intent) {
        val key = intent.getIntExtra(EXTRA_KEY, -1)
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            // The system needs a confirmation (Play Protect, a verifier, or a non-silent install). Show it so a person at
            // the tablet can accept, and keep waiting: the final status arrives after they do.
            @Suppress("DEPRECATION")
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            val listener = pendingListeners[key]
            if (confirm != null && (listener != null || (key == SELF_UNINSTALL_KEY && waiters[key] != null))) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { context.startActivity(confirm) }
                listener?.invoke()
                return
            }
        }
        waiters[key]?.complete(Result(status, message))
    }

    companion object {
        const val ACTION_INSTALL = "company.moonlit.agent.INSTALL_RESULT"
        const val ACTION_UNINSTALL = "company.moonlit.agent.UNINSTALL_RESULT"
        const val EXTRA_KEY = "key"
        val SELF_UNINSTALL_KEY = "company.moonlit.agent".hashCode() and 0x7fffffff
        val waiters = ConcurrentHashMap<Int, CompletableDeferred<Result>>()

        /** Called when a session needs user confirmation (install sessions only). */
        val pendingListeners = ConcurrentHashMap<Int, () -> Unit>()
    }
}
