package company.moonlit.agent.commands

import company.moonlit.agent.util.KvStore
import org.json.JSONArray
import org.json.JSONObject

/** [label] is short human text ("Restart") and [requestedByName] the MyMoonlit admin, both for the on-screen notice. */
data class Command(
    val id: String,
    val type: String,
    val params: JSONObject,
    val issuedAt: Long,
    val expiresAt: Long,
    val label: String? = null,
    val requestedByName: String? = null,
) {
    companion object {
        fun parse(o: JSONObject): Command? {
            val id = o.optString("id")
            val type = o.optString("type")
            if (id.isEmpty() || type.isEmpty()) return null
            return Command(
                id, type, o.optJSONObject("params") ?: JSONObject(), o.optLong("issuedAt", 0), o.optLong("expiresAt", 0),
                label = o.optString("label").ifEmpty { null },
                requestedByName = o.optString("requestedByName").ifEmpty { null },
            )
        }

        fun parseList(a: JSONArray?): List<Command> =
            if (a == null) emptyList() else (0 until a.length()).mapNotNull { a.optJSONObject(it)?.let(::parse) }
    }
}

/** Result of running a command. [afterAck] runs only after the final ack was delivered (used by `release`). */
class Outcome(
    val ok: Boolean,
    val result: JSONObject? = null,
    val error: String? = null,
    val afterAck: (suspend () -> Unit)? = null,
) {
    companion object {
        fun done(result: JSONObject? = null, afterAck: (suspend () -> Unit)? = null) = Outcome(true, result, null, afterAck)
        fun failed(error: String) = Outcome(false, null, error)
    }
}

interface CommandExecutor {
    suspend fun execute(cmd: Command): Outcome
}

/**
 * Server reply to an ack. [accepted] is false when the ack could not be delivered. [status] is the command's
 * server-side status echoed in the response (absent from older servers).
 */
data class AckResult(val accepted: Boolean, val status: String?) {
    /** The server cancelled or expired the command: it must not be executed. */
    val aborted: Boolean get() = status == "cancelled" || status == "expired"

    /** The server confirms the command is still live (running/approved/pending). Required before `wipe`. */
    val confirmsRunning: Boolean get() = accepted && status in LIVE_STATUSES

    companion object {
        val LIVE_STATUSES = setOf("running", "approved", "pending")
    }
}

/** Sends an ack and returns the server's reply. */
fun interface Acker {
    suspend fun ack(id: String, status: String, result: JSONObject?, error: String?): AckResult
}

/**
 * Persistent record of every command id this device has seen. This is what makes execution
 * idempotent across retries, polls and process death. Entries: id -> {s: status, r: result, e: error, a: acked}.
 */
class ExecutedLog(private val kv: KvStore, private val cap: Int = 500) {
    data class Entry(val id: String, val status: String, val result: String?, val error: String?, val acked: Boolean)

    private fun load(): JSONArray = runCatching { JSONArray(kv.getString(KEY) ?: "[]") }.getOrDefault(JSONArray())

    fun get(id: String): Entry? {
        val a = load()
        for (i in 0 until a.length()) {
            val o = a.getJSONObject(i)
            if (o.getString("id") == id) {
                return Entry(id, o.getString("s"), o.optString("r").ifEmpty { null }, o.optString("e").ifEmpty { null }, o.optBoolean("a", false))
            }
        }
        return null
    }

    @Synchronized
    fun put(e: Entry) {
        val a = load()
        val out = JSONArray()
        for (i in 0 until a.length()) if (a.getJSONObject(i).getString("id") != e.id) out.put(a.get(i))
        out.put(
            JSONObject().put("id", e.id).put("s", e.status).put("a", e.acked)
                .apply { e.result?.let { put("r", it) }; e.error?.let { put("e", it) } },
        )
        val trimmed = JSONArray()
        for (i in maxOf(0, out.length() - cap) until out.length()) trimmed.put(out.get(i))
        kv.putString(KEY, trimmed.toString())
    }

    private companion object {
        const val KEY = "executedCommands"
    }
}

/**
 * Drives a command through received -> running -> done/failed exactly once.
 * Pure Kotlin so it is unit-tested on the JVM.
 */
class CommandProcessor(
    private val log: ExecutedLog,
    private val acker: Acker,
    private val executor: CommandExecutor,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    /** Commands that, if found `running` after a restart, have in fact taken effect. */
    private val completedByRestart: Set<String> = setOf("reboot", "wipe", "release"),
    /** Commands that must get a `running` ack whose server status is still live before they execute. */
    private val requireConfirmedRunning: Set<String> = setOf("wipe"),
) {
    suspend fun process(cmd: Command) {
        val prior = log.get(cmd.id)
        if (prior != null) {
            when (prior.status) {
                "done", "failed" -> {
                    // Never run twice. Re-deliver a missed final ack, nothing more.
                    if (!prior.acked) {
                        val ok = acker.ack(cmd.id, prior.status, prior.result?.let { JSONObject(it) }, prior.error).accepted
                        if (ok) log.put(prior.copy(acked = true))
                    }
                    return
                }
                "running" -> {
                    // The process died (or the device rebooted) while running it. Do not run it again.
                    val finalStatus = if (cmd.type in completedByRestart) "done" else "failed"
                    val err = if (finalStatus == "failed") "interrupted" else null
                    val e = prior.copy(status = finalStatus, error = err, acked = false)
                    log.put(e)
                    if (acker.ack(cmd.id, finalStatus, null, err).accepted) log.put(e.copy(acked = true))
                    return
                }
                // "received": acked but not started yet: fall through and start it.
            }
        }

        if (cmd.expiresAt in 1 until nowMs()) {
            finish(cmd, Outcome.failed("expired"))
            return
        }

        if (prior == null) {
            log.put(ExecutedLog.Entry(cmd.id, "received", null, null, false))
            if (acker.ack(cmd.id, "received", null, null).aborted) {
                abort(cmd)
                return
            }
        }
        // Persist `running` BEFORE telling the server and before executing, so a crash mid-run cannot repeat it.
        log.put(ExecutedLog.Entry(cmd.id, "running", null, null, false))
        val running = acker.ack(cmd.id, "running", null, null)
        if (running.aborted) {
            abort(cmd)
            return
        }
        if (cmd.type in requireConfirmedRunning && !running.confirmsRunning) {
            finish(cmd, Outcome.failed("server did not confirm running; not executing"))
            return
        }

        val outcome = try {
            executor.execute(cmd)
        } catch (t: Throwable) {
            Outcome.failed("exception: " + (t.message ?: t.javaClass.simpleName).take(200))
        }
        finish(cmd, outcome)
        outcome.afterAck?.let { runCatching { it() } }
    }

    private suspend fun finish(cmd: Command, o: Outcome) {
        val status = if (o.ok) "done" else "failed"
        val entry = ExecutedLog.Entry(cmd.id, status, o.result?.toString(), o.error, false)
        log.put(entry)
        if (acker.ack(cmd.id, status, o.result, o.error).accepted) log.put(entry.copy(acked = true))
    }

    /** The server cancelled or expired this command: record it as terminal without executing or acking again. */
    private fun abort(cmd: Command) {
        log.put(ExecutedLog.Entry(cmd.id, "failed", null, "cancelled by server", true))
    }
}
