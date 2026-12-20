package company.moonlit.agent

import company.moonlit.agent.kiosk.CodeRole
import company.moonlit.agent.kiosk.CodeRoles
import company.moonlit.agent.kiosk.SessionLogic
import company.moonlit.agent.kiosk.SupportCodes
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class CodeRolesTest {
    private fun b64(n: Int, c: Int) = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(n) { c.toByte() })
    private fun entry(id: String, role: String?) = JSONObject().put("id", id).put("label", id).put("alg", "pbkdf2-sha256").put("iterations", 100_000)
        .put("salt", b64(16, 1)).put("hash", b64(32, 2)).apply { role?.let { put("role", it) } }

    @Test fun rolesComeFromTheServer_elseFromTheId() {
        assertEquals(CodeRole.STAFF, CodeRoles.forId("device", null))
        assertEquals(CodeRole.STAFF, CodeRoles.forId("staff", null))
        assertEquals(CodeRole.STORE, CodeRoles.forId("a1b2c3", null))
        assertEquals(CodeRole.STAFF, CodeRoles.forId("a1b2c3", "staff"))
        assertEquals(CodeRole.STORE, CodeRoles.forId("staff", "store"))
    }

    @Test fun storedCodesKeepTheirRole() {
        val json = SupportCodes.normalizedJson(JSONArray().put(entry("staff", "staff")).put(entry("x1", "store")).put(entry("device", null)), null)
        val codes = SupportCodes.parseStored(json).associate { it.id to it.role }
        assertEquals(mapOf("staff" to CodeRole.STAFF, "x1" to CodeRole.STORE, "device" to CodeRole.STAFF), codes)
    }

    @Test fun aStoreCodeNeverOpensTheAndroidOs() {
        assertFalse(CodeRoles.allowed(CodeRoles.Purpose.STAFF, CodeRole.STORE))
        assertTrue(CodeRoles.allowed(CodeRoles.Purpose.STAFF, CodeRole.STAFF))
        assertTrue(CodeRoles.allowed(CodeRoles.Purpose.DRAWER, CodeRole.STORE))
        assertTrue(CodeRoles.allowed(CodeRoles.Purpose.SETTINGS, CodeRole.STORE))
        val codes = SupportCodes.parseStored(SupportCodes.normalizedJson(JSONArray().put(entry("staff", "staff")).put(entry("x1", "store")), null))
        assertEquals(listOf("staff"), CodeRoles.forPurpose(codes, CodeRoles.Purpose.STAFF).map { it.id })
        assertEquals(listOf("staff", "x1"), CodeRoles.forPurpose(codes, CodeRoles.Purpose.DRAWER).map { it.id })
    }

    @Test fun theStaffCodeOpensFullUnlockLikeTheDevicePin() {
        assertEquals(SessionLogic.Entry.FULL, SessionLogic.entryFor("staff", true))
        assertEquals(SessionLogic.Entry.FULL, SessionLogic.entryFor("device", true))
        assertEquals(SessionLogic.Entry.TIMED, SessionLogic.entryFor("staff", false))
        assertEquals(SessionLogic.Entry.TIMED, SessionLogic.entryFor("x1", true))
    }
}

class BrightnessLogicTest {
    @Test fun endsAndRoundTrip() {
        assertEquals(1, company.moonlit.agent.kiosk.BrightnessLogic.toSystem(0))
        assertEquals(255, company.moonlit.agent.kiosk.BrightnessLogic.toSystem(100))
        assertTrue(company.moonlit.agent.kiosk.BrightnessLogic.toSystem(50) < 128) // perceptual curve keeps the low end usable
        for (p in listOf(10, 30, 50, 80, 100)) {
            val back = company.moonlit.agent.kiosk.BrightnessLogic.toPercent(company.moonlit.agent.kiosk.BrightnessLogic.toSystem(p))
            assertTrue("$p -> $back", Math.abs(back - p) <= 2)
        }
        assertEquals(0, company.moonlit.agent.kiosk.BrightnessLogic.toSystem(-5).let { company.moonlit.agent.kiosk.BrightnessLogic.toPercent(it) })
    }
}
