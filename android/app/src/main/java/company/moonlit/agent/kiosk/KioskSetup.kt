package company.moonlit.agent.kiosk

import kotlinx.coroutines.channels.Channel

/** Live status of the automatic kiosk-app install, shown on the Setup screen. */
sealed class SetupStatus {
    data object WaitingCatalog : SetupStatus()
    data class Downloading(val pct: Int?) : SetupStatus()
    data object Installing : SetupStatus()
    /** The system asked for a confirmation (Play Protect or a verifier) that a person at the tablet must accept. */
    data object NeedsConfirmation : SetupStatus()
    data class Failed(val code: String, val retryAtMs: Long) : SetupStatus()
}

object KioskSetup {
    @Volatile var status: SetupStatus = SetupStatus.WaitingCatalog

    /** Wakes the install loop (retry button, a heartbeat that saw a new kiosk version). */
    val wake = Channel<Unit>(Channel.CONFLATED)

    const val APP_NAME = "Passport OS"
    const val TITLE = "Setting up your Moonlit Device"

    fun describe(s: SetupStatus, nowMs: Long): String = when (s) {
        SetupStatus.WaitingCatalog -> "Waiting for $APP_NAME to be approved in MyMoonlit"
        is SetupStatus.Downloading -> if (s.pct != null) "Downloading $APP_NAME… ${s.pct}%" else "Downloading $APP_NAME…"
        SetupStatus.Installing -> "Installing $APP_NAME…"
        SetupStatus.NeedsConfirmation -> "Needs confirmation on this tablet"
        is SetupStatus.Failed -> {
            val secs = ((s.retryAtMs - nowMs).coerceAtLeast(0) + 999) / 1000
            "Install failed (${s.code}) \u2014 " + if (secs > 0) "retrying in ${secs}s" else "retrying…"
        }
    }
}
