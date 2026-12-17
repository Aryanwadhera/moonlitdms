package company.moonlit.agent

import company.moonlit.agent.commands.AckResult
import company.moonlit.agent.commands.Acker
import company.moonlit.agent.commands.ApkVerify
import company.moonlit.agent.commands.Command
import company.moonlit.agent.commands.CommandExecutor
import company.moonlit.agent.commands.CommandProcessor
import company.moonlit.agent.commands.ExecutedLog
import company.moonlit.agent.commands.Outcome
import company.moonlit.agent.util.MemoryKv
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CommandProcessorTest {
    class Recorder : Acker {
        val acks = mutableListOf<String>()
        var online = true
        /** Server status echoed for an ack of the given status; null mimics an older server. */
        var respond: (String) -> String? = { null }
        override suspend fun ack(id: String, status: String, result: JSONObject?, error: String?): AckResult {
            if (!online) return AckResult(false, null)
            acks.add("$id:$status")
            return AckResult(true, respond(status))
        }
    }

    class Exec(var outcome: Outcome = Outcome.done()) : CommandExecutor {
        var runs = 0
        override suspend fun execute(cmd: Command): Outcome {
            runs++
            return outcome
        }
    }

    private fun cmd(id: String = "c1", type: String = "lock", expiresAt: Long = 0) =
        Command(id, type, JSONObject(), 0, expiresAt)

    @Test
    fun ackSequenceIsReceivedRunningDone() = runBlocking {
        val kv = MemoryKv(); val a = Recorder(); val e = Exec()
        CommandProcessor(ExecutedLog(kv), a, e).process(cmd())
        assertEquals(listOf("c1:received", "c1:running", "c1:done"), a.acks)
        assertEquals(1, e.runs)
    }

    @Test
    fun doneCommandNeverRunsTwice() = runBlocking {
        val kv = MemoryKv(); val a = Recorder(); val e = Exec()
        val p = CommandProcessor(ExecutedLog(kv), a, e)
        p.process(cmd()); p.process(cmd()); p.process(cmd())
        assertEquals(1, e.runs)
        assertEquals(3, a.acks.size) // no duplicate acks once the final ack was delivered
    }

    @Test
    fun survivesRestartBecauseIdsArePersisted() = runBlocking {
        val kv = MemoryKv(); val a = Recorder(); val e = Exec()
        CommandProcessor(ExecutedLog(kv), a, e).process(cmd())
        // "new process": fresh objects, same storage
        CommandProcessor(ExecutedLog(kv), Recorder(), e).process(cmd())
        assertEquals(1, e.runs)
    }

    @Test
    fun missedFinalAckIsRedeliveredWithoutRerunning() = runBlocking {
        val kv = MemoryKv(); val a = Recorder(); val e = Exec()
        val p = CommandProcessor(ExecutedLog(kv), a, e)
        a.online = false
        p.process(cmd())
        assertTrue(a.acks.isEmpty())
        a.online = true
        p.process(cmd())
        assertEquals(1, e.runs)
        assertEquals(listOf("c1:done"), a.acks)
    }

    @Test
    fun failureIsAckedFailedAndNotRetried() = runBlocking {
        val kv = MemoryKv(); val a = Recorder(); val e = Exec(Outcome.failed("boom"))
        val p = CommandProcessor(ExecutedLog(kv), a, e)
        p.process(cmd()); p.process(cmd())
        assertEquals(1, e.runs)
        assertEquals("c1:failed", a.acks.last())
    }

    @Test
    fun throwingExecutorBecomesFailed() = runBlocking {
        val a = Recorder()
        val e = object : CommandExecutor {
            override suspend fun execute(cmd: Command): Outcome = throw IllegalStateException("x")
        }
        CommandProcessor(ExecutedLog(MemoryKv()), a, e).process(cmd())
        assertEquals("c1:failed", a.acks.last())
    }

    @Test
    fun expiredCommandIsFailedWithoutRunning() = runBlocking {
        val a = Recorder(); val e = Exec()
        CommandProcessor(ExecutedLog(MemoryKv()), a, e, nowMs = { 1000 }).process(cmd(expiresAt = 500))
        assertEquals(0, e.runs)
        assertEquals("c1:failed", a.acks.last())
    }

    @Test
    fun interruptedRunningCommandIsNotRerun() = runBlocking {
        val kv = MemoryKv(); val log = ExecutedLog(kv)
        log.put(ExecutedLog.Entry("c1", "running", null, null, false))
        val a = Recorder(); val e = Exec()
        CommandProcessor(log, a, e).process(cmd(type = "install_app"))
        assertEquals(0, e.runs)
        assertEquals(listOf("c1:failed"), a.acks)
    }

    @Test
    fun rebootThatWasRunningIsTreatedAsDoneAfterRestart() = runBlocking {
        val log = ExecutedLog(MemoryKv())
        log.put(ExecutedLog.Entry("c1", "running", null, null, false))
        val a = Recorder(); val e = Exec()
        CommandProcessor(log, a, e).process(cmd(type = "reboot"))
        assertEquals(0, e.runs)
        assertEquals(listOf("c1:done"), a.acks)
    }

    @Test
    fun afterAckRunsOnlyAfterFinalAck() = runBlocking {
        val a = Recorder(); var order = ""
        val e = Exec(Outcome.done(afterAck = { order += "after;" }))
        val rec = object : Acker {
            override suspend fun ack(id: String, status: String, result: JSONObject?, error: String?): AckResult {
                order += "$status;"; return a.ack(id, status, result, error)
            }
        }
        CommandProcessor(ExecutedLog(MemoryKv()), rec, e).process(cmd(type = "release"))
        assertEquals("received;running;done;after;", order)
    }

    @Test
    fun cancelledOnReceivedAckIsNotExecuted() = runBlocking {
        val a = Recorder().apply { respond = { if (it == "received") "cancelled" else "running" } }; val e = Exec()
        CommandProcessor(ExecutedLog(MemoryKv()), a, e).process(cmd())
        assertEquals(0, e.runs)
        assertEquals(listOf("c1:received"), a.acks)
    }

    @Test
    fun cancelledOrExpiredOnRunningAckIsNotExecutedAndNeverReRun() = runBlocking {
        for (st in listOf("cancelled", "expired")) {
            val kv = MemoryKv(); val a = Recorder().apply { respond = { if (it == "running") st else "approved" } }; val e = Exec()
            val p = CommandProcessor(ExecutedLog(kv), a, e)
            p.process(cmd(type = "lock"))
            p.process(cmd(type = "lock"))
            assertEquals(st, 0, e.runs)
            assertEquals(listOf("c1:received", "c1:running"), a.acks)
        }
    }

    @Test
    fun liveServerStatusRunsNormally() = runBlocking {
        val a = Recorder().apply { respond = { "running" } }; val e = Exec()
        CommandProcessor(ExecutedLog(MemoryKv()), a, e).process(cmd())
        assertEquals(1, e.runs)
        assertEquals("c1:done", a.acks.last())
    }

    @Test
    fun wipeNeedsALiveRunningStatusBeforeExecuting() = runBlocking {
        for (st in listOf("running", "approved", "pending")) {
            val a = Recorder().apply { respond = { st } }; val e = Exec()
            CommandProcessor(ExecutedLog(MemoryKv()), a, e).process(cmd(type = "wipe"))
            assertEquals(st, 1, e.runs)
        }
    }

    @Test
    fun wipeIsRefusedWhenStatusMissingCancelledOrAckLost() = runBlocking {
        // Old server (no status), cancelled, expired, an unknown status, and an unreachable server: never wipe.
        val cases: List<(String) -> String?> = listOf({ null }, { if (it == "running") "cancelled" else "approved" },
            { if (it == "running") "expired" else "approved" }, { "done" })
        for (r in cases) {
            val a = Recorder().apply { respond = r }; val e = Exec()
            CommandProcessor(ExecutedLog(MemoryKv()), a, e).process(cmd(type = "wipe"))
            assertEquals(0, e.runs)
        }
        val off = Recorder().apply { online = false }; val e2 = Exec()
        CommandProcessor(ExecutedLog(MemoryKv()), off, e2).process(cmd(type = "wipe"))
        assertEquals(0, e2.runs)
    }

    @Test
    fun logIsBounded() {
        val log = ExecutedLog(MemoryKv(), cap = 3)
        for (i in 1..5) log.put(ExecutedLog.Entry("c$i", "done", null, null, true))
        assertFalse(log.get("c1") != null)
        assertTrue(log.get("c5") != null)
    }

    @Test
    fun fingerprintComparisonAcceptsHexAndBase64Url() {
        val digest = ByteArray(32) { it.toByte() }
        val hex = digest.joinToString("") { "%02x".format(it) }
        val b64 = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
        assertTrue(ApkVerify.fingerprintEquals(hex, digest))
        assertTrue(ApkVerify.fingerprintEquals(hex.uppercase().chunked(2).joinToString(":"), digest))
        assertTrue(ApkVerify.fingerprintEquals(b64, digest))
        assertFalse(ApkVerify.fingerprintEquals("00".repeat(32), digest))
        assertFalse(ApkVerify.fingerprintEquals("nonsense", digest))
    }
}
