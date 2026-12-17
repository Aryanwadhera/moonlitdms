package company.moonlit.agent.commands

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import org.json.JSONObject

/** An install that ended without success. [code] is short and safe to show on the Setup screen and send as telemetry. */
class InstallFailure(val code: String, message: String) : Exception(message)

/**
 * `withTimeout` throws TimeoutCancellationException, which IS a CancellationException. Rethrowing every
 * CancellationException turns a timeout into a silently dead loop (agent 1.2.0 stuck on "Installing"). Only a
 * cancelled scope may propagate; anything else is an ordinary failure for the caller to handle.
 */
suspend fun CancellationException.rethrowIfScopeCancelled() {
    if (!currentCoroutineContext().isActive) throw this
}

/** Telemetry `install` (docs/AGENT.md section 5). */
object InstallState {
    const val DOWNLOADING = "downloading"
    const val VERIFYING = "verifying"
    const val INSTALLING = "installing"
    const val NEEDS_USER_ACTION = "needs_user_action"
    const val INSTALLED = "installed"
    const val FAILED = "failed"

    fun isTerminal(state: String): Boolean = state == INSTALLED || state == FAILED
}

data class InstallReport(
    val pkg: String,
    val versionCode: Long?,
    val state: String,
    val pct: Int?,
    val code: String?,
    val message: String?,
    val at: Long,
) {
    fun toJson(): JSONObject = JSONObject().put("package", pkg).put("state", state).put("at", at).apply {
        versionCode?.let { put("versionCode", it) }
        pct?.let { put("pct", it) }
        code?.let { put("code", it.take(60)) }
        message?.let { put("message", it.take(MAX_MESSAGE)) }
    }

    companion object {
        const val MAX_MESSAGE = 200
    }
}

/**
 * Tracks the install in flight. A heartbeat includes the current report while the install is pending (downloading,
 * verifying, installing, needs_user_action) and exactly once after it ends (installed or failed), counted as sent only
 * when the heartbeat really went out ([markSent]). `at` changes only on a state change, so the server can dedupe on it.
 */
class InstallTelemetry(private val nowMs: () -> Long = { System.currentTimeMillis() }) {
    private var current: InstallReport? = null
    private var terminalSent = false

    @Synchronized
    fun begin(pkg: String, versionCode: Long?) {
        current = InstallReport(pkg, versionCode, InstallState.DOWNLOADING, null, null, null, nowMs())
        terminalSent = false
    }

    @Synchronized
    fun update(state: String, pct: Int? = null, code: String? = null, message: String? = null) {
        val c = current ?: return
        if (InstallState.isTerminal(c.state)) return
        current = c.copy(
            state = state,
            pct = pct?.coerceIn(0, 100),
            code = code,
            message = message?.take(InstallReport.MAX_MESSAGE),
            at = if (c.state == state) c.at else nowMs(),
        )
    }

    @Synchronized
    fun forHeartbeat(): InstallReport? {
        val c = current ?: return null
        return if (InstallState.isTerminal(c.state) && terminalSent) null else c
    }

    @Synchronized
    fun markSent(report: InstallReport?) {
        if (report != null && report == current && InstallState.isTerminal(report.state)) terminalSent = true
    }

    @Synchronized
    fun pending(): Boolean = current?.let { !InstallState.isTerminal(it.state) } ?: false
}

object Installs {
    val telemetry = InstallTelemetry()
}

/** Self-update bookkeeping: the process is replaced by the new version, so the command is acked on the next start. */
object SelfUpdateAck {
    data class Outcome(val status: String, val error: String?)

    /** "done" when the installed versionCode reached the target, otherwise "failed". */
    fun decide(installedVersionCode: Long?, targetVersionCode: Long): Outcome =
        if (installedVersionCode != null && installedVersionCode >= targetVersionCode) Outcome("done", null)
        else Outcome("failed", "update did not take effect")
}
