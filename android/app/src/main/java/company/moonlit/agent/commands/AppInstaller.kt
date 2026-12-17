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
import kotlinx.coroutines.withTimeout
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
    }

    suspend fun install(release: AppRelease, progress: Progress? = null): Result<Unit> {
        val dir = File(ctx.cacheDir, "apks").apply { mkdirs() }
        val apk = File(dir, "${release.packageName}-${release.versionCode}.apk")
        try {
            progress?.onDownload(null)
            ctx.graph.client.download(release.url, apk) { done, total ->
                progress?.onDownload(if (total > 0) (done * 100 / total).toInt().coerceIn(0, 100) else null)
            }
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
            progress?.onInstalling()
            return commit(apk, release.packageName)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            return Result.failure(e)
        } finally {
            apk.delete()
        }
    }

    private suspend fun commit(apk: File, pkg: String): Result<Unit> {
        val installer = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(pkg)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        val waiter = CompletableDeferred<InstallResultReceiver.Result>()
        InstallResultReceiver.waiters[id] = waiter
        try {
            installer.openSession(id).use { session ->
                apk.inputStream().use { ins -> session.openWrite("base.apk", 0, apk.length()).use { out -> ins.copyTo(out); session.fsync(out) } }
                session.commit(pendingIntent(id, InstallResultReceiver.ACTION_INSTALL).intentSender)
            }
            val r = withTimeout(5 * 60_000L) { waiter.await() }
            return if (r.status == PackageInstaller.STATUS_SUCCESS) Result.success(Unit)
            else Result.failure(IllegalStateException("install failed: status ${r.status} ${r.message.orEmpty()}".take(200)))
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            return Result.failure(e)
        } finally {
            InstallResultReceiver.waiters.remove(id)
        }
    }

    suspend fun uninstall(pkg: String): Result<Unit> {
        val installer = ctx.packageManager.packageInstaller
        val key = pkg.hashCode() and 0x7fffffff
        val waiter = CompletableDeferred<InstallResultReceiver.Result>()
        InstallResultReceiver.waiters[key] = waiter
        return try {
            installer.uninstall(pkg, pendingIntent(key, InstallResultReceiver.ACTION_UNINSTALL).intentSender)
            val r = withTimeout(2 * 60_000L) { waiter.await() }
            if (r.status == PackageInstaller.STATUS_SUCCESS) Result.success(Unit)
            else Result.failure(IllegalStateException("uninstall failed: status ${r.status}"))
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
}

/** Receives PackageInstaller results and completes the waiting coroutine. */
class InstallResultReceiver : BroadcastReceiver() {
    data class Result(val status: Int, val message: String?)

    override fun onReceive(context: Context, intent: Intent) {
        val key = intent.getIntExtra(EXTRA_KEY, -1)
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            // Silent install was not permitted (not device owner, or release uninstalling itself):
            // surface the system confirmation if a waiter wants it, otherwise it is a failure.
            @Suppress("DEPRECATION")
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            val w = waiters[key]
            if (confirm != null && w != null && key == SELF_UNINSTALL_KEY) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { context.startActivity(confirm) }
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
    }
}
