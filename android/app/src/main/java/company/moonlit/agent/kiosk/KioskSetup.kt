package company.moonlit.agent.kiosk

import kotlinx.coroutines.channels.Channel

/** Live status of the automatic kiosk-app install, shown on the Setup screen. */
sealed class SetupStatus {
    data object WaitingCatalog : SetupStatus()
    data class Downloading(val pct: Int?) : SetupStatus()
    data object Installing : SetupStatus()
    data class Failed(val code: String, val retryAtMs: Long) : SetupStatus()
}

object KioskSetup {
    @Volatile var status: SetupStatus = SetupStatus.WaitingCatalog

    /** Wakes the install loop (retry button, a heartbeat that saw a new kiosk version). */
    val wake = Channel<Unit>(Channel.CONFLATED)

    fun describe(s: SetupStatus, nowMs: Long): String = when (s) {
        SetupStatus.WaitingCatalog -> "Waiting for the catalog…"
        is SetupStatus.Downloading -> if (s.pct != null) "Downloading ${s.pct}%" else "Downloading…"
        SetupStatus.Installing -> "Installing…"
        is SetupStatus.Failed -> {
            val secs = ((s.retryAtMs - nowMs).coerceAtLeast(0) + 999) / 1000
            "Install failed (${s.code}). " + if (secs > 0) "Retrying in ${secs}s." else "Retrying…"
        }
    }
}
