package company.moonlit.agent.kiosk

import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/** One titled block of label/value rows on the Device details screen. */
data class DetailsSection(val title: String, val rows: List<Pair<String, String>>, val note: String? = null)

/**
 * Pure formatting for the unlocked "Device details" screen (`GET /agent/v1/device-info`). No Android types except
 * org.json, so it is unit-tested on the JVM. Every missing field reads "Not recorded"; secrets only ever arrive as
 * their last four characters and are shown masked.
 */
object DeviceDetailsFormat {
    const val NOT_RECORDED = "Not recorded"
    const val NO_INSURANCE = "No active insurance on record."
    const val NO_PLANS = "No active data plans on record."
    private const val BULLETS = "••••"

    /** Calendar dates are stored as UTC-midnight epoch ms; show that calendar day, whatever the tablet's time zone. */
    private val DATE_ZONE: ZoneId = ZoneOffset.UTC

    /** "5 Jan 2027". [zone] is only for tests. */
    fun date(ms: Long?, locale: Locale = Locale.getDefault(), zone: ZoneId = DATE_ZONE): String {
        if (ms == null || ms <= 0) return NOT_RECORDED
        return runCatching { DateTimeFormatter.ofPattern("d MMM yyyy", locale).format(Instant.ofEpochMilli(ms).atZone(zone)) }.getOrDefault(NOT_RECORDED)
    }

    /** Whole calendar days from today (in the tablet's zone) to the stored end date. Negative once it has passed. */
    fun daysUntil(endMs: Long, nowMs: Long, deviceZone: ZoneId = ZoneId.systemDefault()): Long {
        val today = Instant.ofEpochMilli(nowMs).atZone(deviceZone).toLocalDate()
        val end = Instant.ofEpochMilli(endMs).atZone(DATE_ZONE).toLocalDate()
        return ChronoUnit.DAYS.between(today, end)
    }

    /** "Expired", "Expires today", "Expires in 1 day", "Expires in N days"; null when there is no end date. */
    fun expiry(endMs: Long?, nowMs: Long, deviceZone: ZoneId = ZoneId.systemDefault()): String? {
        if (endMs == null || endMs <= 0) return null
        return when (val d = daysUntil(endMs, nowMs, deviceZone)) {
            in Long.MIN_VALUE..-1L -> "Expired"
            0L -> "Expires today"
            1L -> "Expires in 1 day"
            else -> "Expires in $d days"
        }
    }

    /** "5 Jan 2027 · Expires in 20 days", or just the date for a record that has no expiry wording (renewals). */
    fun dateWithExpiry(endMs: Long?, nowMs: Long, locale: Locale = Locale.getDefault(), deviceZone: ZoneId = ZoneId.systemDefault()): String {
        val d = date(endMs, locale)
        val e = expiry(endMs, nowMs, deviceZone)
        return if (e == null) d else "$d · $e"
    }

    /** "Policy •••• 1234". Only the last four characters are ever used, even if a longer value slipped in. */
    fun masked(prefix: String, last4: String?): String {
        val t = last4?.trim().orEmpty()
        if (t.isEmpty()) return NOT_RECORDED
        return "$prefix $BULLETS ${t.takeLast(4)}"
    }

    /** "deployed" -> "Deployed", "passport_kiosk" -> "Passport kiosk". */
    fun humanize(s: String?): String {
        val t = s?.trim().orEmpty().replace('_', ' ')
        return if (t.isEmpty()) NOT_RECORDED else t.replaceFirstChar { it.uppercase() }
    }

    fun text(s: String?): String = s?.trim()?.takeIf { it.isNotEmpty() } ?: NOT_RECORDED

    fun openClaims(n: Int?): String = when {
        n == null || n < 0 -> NOT_RECORDED
        n == 0 -> "None"
        n == 1 -> "1 open claim"
        else -> "$n open claims"
    }

    /** What to tell staff when the fetch failed. Never a raw error. */
    fun errorMessage(httpCode: Int?, revoked: Boolean, offline: Boolean): String = when {
        revoked -> "This tablet is not managed by Moonlit right now. Ask your Moonlit admin."
        offline -> "Can't reach Moonlit. Check the Wi-Fi and try again."
        httpCode == 401 -> "Couldn't confirm this tablet with Moonlit. Try again in a moment."
        httpCode != null && httpCode >= 500 -> "Moonlit is having trouble right now. Try again in a moment."
        else -> "Couldn't load the device details. Try again."
    }

    // ---- JSON helpers: JSON null and blank strings are both "missing" ----

    private fun str(o: JSONObject?, k: String): String? =
        if (o == null || !o.has(k) || o.isNull(k)) null else (o.opt(k) as? String)?.trim()?.takeIf { it.isNotEmpty() }

    private fun lng(o: JSONObject?, k: String): Long? =
        if (o == null || !o.has(k) || o.isNull(k)) null else (o.opt(k) as? Number)?.toLong()

    private fun int(o: JSONObject?, k: String): Int? =
        if (o == null || !o.has(k) || o.isNull(k)) null else (o.opt(k) as? Number)?.toInt()

    private fun arr(o: JSONObject, k: String): JSONArray = o.optJSONArray(k) ?: JSONArray()

    /** The server sections, in screen order. Tolerates any missing part of the body. */
    fun sections(body: JSONObject, nowMs: Long, locale: Locale = Locale.getDefault(), deviceZone: ZoneId = ZoneId.systemDefault()): List<DetailsSection> {
        val device = body.optJSONObject("device")
        val loc = body.optJSONObject("location")
        val assign = body.optJSONObject("assignment")
        val purchase = body.optJSONObject("purchase")
        val warranty = body.optJSONObject("warranty")
        val ins = body.optJSONObject("insurance")
        val passport = body.optJSONObject("passport")
        val out = ArrayList<DetailsSection>()

        out += DetailsSection(
            "Device",
            listOf(
                "Asset tag" to text(str(device, "assetTag")),
                "Name" to text(str(device, "name")),
                "Type" to humanize(str(device, "type")),
                "Make" to text(str(device, "make")),
                "Model" to text(str(device, "model")),
                "Serial" to text(str(device, "serial")),
                "IMEI" to masked("IMEI", str(device, "imeiLast4")),
                "Status" to humanize(str(device, "status")),
                "Purpose" to humanize(str(device, "purpose")),
                "Passport" to text(str(passport, "label")),
            ),
        )

        out += DetailsSection(
            "Store & assignment",
            buildList {
                add("Store" to text(str(loc, "name")))
                add("Address" to text(str(loc, "address")))
                add("Assigned to" to text(str(assign, "assigneeName")))
                add("Team" to text(str(assign, "assigneeTeam")))
                // Only shown when the device is assigned to a client; older servers never send it.
                str(assign, "clientName")?.let { add("Client" to it) }
            },
        )

        out += DetailsSection(
            "Purchase & warranty",
            listOf(
                "Purchased" to date(lng(purchase, "purchaseDate"), locale),
                "Vendor" to text(str(purchase, "vendor")),
                "Warranty ends" to dateWithExpiry(lng(warranty, "warrantyEnd"), nowMs, locale, deviceZone),
                "Warranty by" to text(str(warranty, "warrantyProvider")),
            ),
        )

        out += if (ins == null) {
            DetailsSection("Insurance", emptyList(), note = NO_INSURANCE)
        } else {
            DetailsSection(
                "Insurance",
                listOf(
                    "Insurer" to text(str(ins, "insurer")),
                    "Coverage" to text(str(ins, "coverageType")),
                    "Starts" to date(lng(ins, "startDate"), locale),
                    "Ends" to dateWithExpiry(lng(ins, "endDate"), nowMs, locale, deviceZone),
                    "Status" to humanize(str(ins, "status")),
                    "Policy number" to masked("Policy", str(ins, "policyNumberLast4")),
                    "Broker" to text(str(ins, "brokerContact")),
                    "Open claims" to openClaims(int(ins, "openClaims")),
                ),
            )
        }

        val plans = arr(body, "dataPlans")
        val planSections = (0 until plans.length()).mapNotNull { plans.optJSONObject(it) }
        out += if (planSections.isEmpty()) {
            DetailsSection("Data plans", emptyList(), note = NO_PLANS)
        } else {
            DetailsSection(
                "Data plans",
                planSections.flatMapIndexed { i, p ->
                    val rows = listOf(
                        "Carrier" to text(str(p, "provider")),
                        "Plan" to text(str(p, "planName")),
                        "Number" to text(str(p, "phoneNumber")),
                        "Allowance" to text(str(p, "dataAllowance")),
                        "Renews" to date(lng(p, "renewalDate"), locale),
                        "SIM card" to masked("SIM", str(p, "iccidLast4")),
                    )
                    val label = str(p, "label")
                    // More than one plan: a heading row keeps them apart.
                    if (planSections.size > 1) listOf("Plan ${i + 1}" to (label ?: text(str(p, "provider")))) + rows else rows
                },
            )
        }
        return out
    }
}
