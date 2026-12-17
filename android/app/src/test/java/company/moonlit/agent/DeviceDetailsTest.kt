package company.moonlit.agent

import company.moonlit.agent.kiosk.DeviceDetailsFormat
import company.moonlit.agent.kiosk.DeviceDetailsFormat.NOT_RECORDED
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId
import java.util.Locale

class DeviceDetailsTest {
    private val utc = ZoneId.of("UTC")
    private val us = Locale.US
    private fun ms(iso: String) = Instant.parse(iso).toEpochMilli()
    private val now = ms("2026-12-17T12:00:00Z")

    @Test fun dates() {
        assertEquals("5 Jan 2027", DeviceDetailsFormat.date(ms("2027-01-05T00:00:00Z"), us))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.date(null, us))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.date(0, us))
    }

    @Test fun dateIsTheStoredCalendarDayInAnyTabletZone() {
        // 00:00 UTC must not slide to the previous day on a tablet in New York.
        assertEquals("5 Jan 2027", DeviceDetailsFormat.date(ms("2027-01-05T00:00:00Z"), us))
    }

    @Test fun expiryWording() {
        fun e(end: String, zone: ZoneId = utc) = DeviceDetailsFormat.expiry(ms(end), now, zone)
        assertEquals("Expired", e("2026-12-16T00:00:00Z"))
        assertEquals("Expires today", e("2026-12-17T00:00:00Z"))
        assertEquals("Expires in 1 day", e("2026-12-18T00:00:00Z"))
        assertEquals("Expires in 20 days", e("2027-01-06T00:00:00Z"))
        assertEquals("Expires in 365 days", e("2027-12-17T00:00:00Z"))
        assertNull(DeviceDetailsFormat.expiry(null, now))
    }

    @Test fun expiryUsesTheTabletsToday() {
        // 02:00 UTC on the 18th is still the 17th in New York, so a warranty ending on the 18th has 1 day left there, 0 in UTC.
        val n = ms("2026-12-18T02:00:00Z")
        val end = ms("2026-12-18T00:00:00Z")
        assertEquals("Expires today", DeviceDetailsFormat.expiry(end, n, utc))
        assertEquals("Expires in 1 day", DeviceDetailsFormat.expiry(end, n, ZoneId.of("America/New_York")))
    }

    @Test fun dateWithExpiry() {
        assertEquals("6 Jan 2027 · Expires in 20 days", DeviceDetailsFormat.dateWithExpiry(ms("2027-01-06T00:00:00Z"), now, us, utc))
        assertEquals("1 Dec 2026 · Expired", DeviceDetailsFormat.dateWithExpiry(ms("2026-12-01T00:00:00Z"), now, us, utc))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.dateWithExpiry(null, now, us, utc))
    }

    @Test fun masking() {
        assertEquals("Policy •••• 1234", DeviceDetailsFormat.masked("Policy", "1234"))
        assertEquals("SIM •••• 5678", DeviceDetailsFormat.masked("SIM", "5678"))
        // Defence in depth: a longer value is cut to its last four characters, never shown whole.
        assertEquals("SIM •••• 4321", DeviceDetailsFormat.masked("SIM", "89014103211118504321"))
        assertFalse(DeviceDetailsFormat.masked("SIM", "89014103211118504321").contains("8901"))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.masked("Policy", null))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.masked("Policy", "  "))
    }

    @Test fun humanizeAndText() {
        assertEquals("Passport kiosk", DeviceDetailsFormat.humanize("passport_kiosk"))
        assertEquals("Deployed", DeviceDetailsFormat.humanize("deployed"))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.humanize(null))
        assertEquals("Acme", DeviceDetailsFormat.text("  Acme "))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.text(""))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.text(null))
    }

    @Test fun openClaims() {
        assertEquals("None", DeviceDetailsFormat.openClaims(0))
        assertEquals("1 open claim", DeviceDetailsFormat.openClaims(1))
        assertEquals("3 open claims", DeviceDetailsFormat.openClaims(3))
        assertEquals(NOT_RECORDED, DeviceDetailsFormat.openClaims(null))
    }

    @Test fun errorsAreNeverRaw() {
        assertTrue(DeviceDetailsFormat.errorMessage(401, revoked = true, offline = false).contains("not managed"))
        assertTrue(DeviceDetailsFormat.errorMessage(null, revoked = false, offline = true).contains("Wi-Fi"))
        assertTrue(DeviceDetailsFormat.errorMessage(503, revoked = false, offline = false).contains("trouble"))
        for (m in listOf(DeviceDetailsFormat.errorMessage(500, false, false), DeviceDetailsFormat.errorMessage(null, false, false), DeviceDetailsFormat.errorMessage(401, false, false))) {
            assertFalse(m.contains("HTTP") || m.contains("Exception") || m.contains("{"))
        }
    }

    private fun rows(sections: List<company.moonlit.agent.kiosk.DetailsSection>, title: String) = sections.first { it.title == title }.rows.toMap()

    @Test fun fullBody() {
        val body = JSONObject(
            """
            {"serverTime":1,"device":{"assetTag":"ML-0001","name":"Tablet 1","type":"tablet","make":"Samsung","model":"Tab A9","serial":"SN1","imeiLast4":"3809","status":"deployed","purpose":"passport_kiosk"},
             "location":{"name":"Downtown","address":"1 Main St"},
             "assignment":{"assigneeName":"Sam","assigneeTeam":"Front desk"},
             "purchase":{"purchaseDate":1700000000000,"vendor":"Best Buy"},
             "warranty":{"warrantyEnd":${ms("2027-01-06T00:00:00Z")},"warrantyProvider":"Samsung"},
             "insurance":{"insurer":"Acme","coverageType":"Accidental","startDate":1700000000000,"endDate":${ms("2026-12-01T00:00:00Z")},"status":"active","policyNumberLast4":"1234","brokerContact":"b@x.co","openClaims":2},
             "dataPlans":[{"provider":"Telco","label":"SIM 1","planName":"10GB","phoneNumber":"+15551230000","dataAllowance":"10 GB","renewalDate":1790000000000,"status":"active","iccidLast4":"5678"}],
             "passport":{"label":"Counter 1"}}
            """.trimIndent(),
        )
        val s = DeviceDetailsFormat.sections(body, now, us, utc)
        assertEquals(listOf("Device", "Store & assignment", "Purchase & warranty", "Insurance", "Data plans"), s.map { it.title })
        assertEquals("IMEI •••• 3809", rows(s, "Device")["IMEI"])
        assertEquals("Passport kiosk", rows(s, "Device")["Purpose"])
        assertEquals("Downtown", rows(s, "Store & assignment")["Store"])
        assertEquals("6 Jan 2027 · Expires in 20 days", rows(s, "Purchase & warranty")["Warranty ends"])
        val ins = rows(s, "Insurance")
        assertEquals("Policy •••• 1234", ins["Policy number"])
        assertEquals("1 Dec 2026 · Expired", ins["Ends"])
        assertEquals("2 open claims", ins["Open claims"])
        val plan = rows(s, "Data plans")
        assertEquals("SIM •••• 5678", plan["SIM card"])
        assertEquals("Telco", plan["Carrier"])
        assertEquals("10 GB", plan["Allowance"])
    }

    @Test fun missingFieldsAreNotRecorded() {
        val body = JSONObject("""{"device":{"assetTag":"ML-9","serial":"S","name":null,"make":"  "},"assignment":{},"purchase":{},"warranty":{},"dataPlans":[]}""")
        val s = DeviceDetailsFormat.sections(body, now, us, utc)
        val d = rows(s, "Device")
        assertEquals("ML-9", d["Asset tag"])
        assertEquals(NOT_RECORDED, d["Name"])
        assertEquals(NOT_RECORDED, d["Make"])
        assertEquals(NOT_RECORDED, d["IMEI"])
        assertEquals(NOT_RECORDED, rows(s, "Store & assignment")["Store"])
        assertEquals(NOT_RECORDED, rows(s, "Purchase & warranty")["Warranty ends"])
        val ins = s.first { it.title == "Insurance" }
        assertTrue(ins.rows.isEmpty())
        assertEquals(DeviceDetailsFormat.NO_INSURANCE, ins.note)
        assertEquals(DeviceDetailsFormat.NO_PLANS, s.first { it.title == "Data plans" }.note)
    }

    @Test fun anEmptyBodyDoesNotCrash() {
        val s = DeviceDetailsFormat.sections(JSONObject("{}"), now, us, utc)
        assertEquals(5, s.size)
        assertTrue(s.first().rows.all { it.second == NOT_RECORDED })
    }

    @Test fun severalPlansAreSeparated() {
        val body = JSONObject("""{"dataPlans":[{"provider":"A","iccidLast4":"1111"},{"provider":"B","label":"Backup","iccidLast4":"2222"}]}""")
        val rows = DeviceDetailsFormat.sections(body, now, us, utc).first { it.title == "Data plans" }.rows
        assertEquals(listOf("Plan 1" to "A", "Plan 2" to "Backup"), rows.filter { it.first.startsWith("Plan ") && it.first != "Plan" })
        assertEquals(2, rows.count { it.first == "SIM card" })
    }
}
