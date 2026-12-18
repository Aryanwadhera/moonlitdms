package company.moonlit.agent.sync

/**
 * Live mode: while an admin has the device page open in MyMoonlit the server sends `liveUntil` (epoch ms, server clock) in
 * heartbeat and commands responses. While now < liveUntil the agent polls every 2 s and heartbeats every 10 s, whatever the
 * screen state. The value lives in memory only: a restart simply waits for the next response.
 */
object LiveMode {
    const val POLL_MS = 2_000L
    const val HEARTBEAT_MS = 10_000L

    fun isLive(liveUntil: Long, nowMs: Long): Boolean = liveUntil > nowMs

    /** Wait before the next command poll. */
    fun pollWaitMs(basePollSeconds: Int, liveUntil: Long, nowMs: Long): Long =
        if (isLive(liveUntil, nowMs)) POLL_MS else basePollSeconds * 1000L

    /** Wait before the next heartbeat. Never longer than the configured interval. */
    fun heartbeatWaitMs(baseSeconds: Int, liveUntil: Long, nowMs: Long): Long {
        val base = baseSeconds * 1000L
        return if (isLive(liveUntil, nowMs)) minOf(HEARTBEAT_MS, base) else base
    }

    /** Polls normally need the screen on or a charger; live mode polls regardless. */
    fun shouldPoll(screenOnOrCharging: Boolean, liveUntil: Long, nowMs: Long): Boolean = screenOnOrCharging || isLive(liveUntil, nowMs)
}

/** In-memory live state shared by the sync loops. [serverNowMs] converts the tablet clock with the learned server offset. */
object LiveState {
    @Volatile var liveUntil: Long = 0L
        private set

    /** Called when live mode starts, so sleeping loops wake up and pick the fast interval. */
    @Volatile var onStart: (() -> Unit)? = null

    /** Records the response's `liveUntil` (null means not live). */
    fun update(newLiveUntil: Long?, serverNowMs: Long) {
        val wasLive = LiveMode.isLive(liveUntil, serverNowMs)
        liveUntil = newLiveUntil ?: 0L
        if (!wasLive && LiveMode.isLive(liveUntil, serverNowMs)) onStart?.invoke()
    }
}
