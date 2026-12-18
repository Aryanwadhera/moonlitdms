package company.moonlit.agent.kiosk

/** Pure rules for the small Moonlit banners drawn over the kiosk app. */
object LowBattery {
    const val THRESHOLD_PERCENT = 15
    const val REPEAT_MS = 15 * 60_000L
    const val SHOW_MS = 8_000L

    /** At or below 15% and not charging, at most once per 15 minutes. [lastShownAt] 0 means never. */
    fun shouldShow(levelPercent: Int, charging: Boolean, lastShownAt: Long, nowMs: Long): Boolean =
        levelPercent in 0..THRESHOLD_PERCENT && !charging && (lastShownAt == 0L || nowMs - lastShownAt >= REPEAT_MS)

    fun title(levelPercent: Int): String = "Battery low: $levelPercent%"
    const val SUBTITLE = "Please plug in the charger."
}

/** Whether banners may draw now: only over the kiosk app (Store Lock), never on agent screens, unlocked sessions or lost mode. */
object BannerGate {
    fun allowed(hasKiosk: Boolean, lost: Boolean, unlocked: Boolean, agentScreenVisible: Boolean): Boolean =
        hasKiosk && !lost && !unlocked && !agentScreenVisible
}
