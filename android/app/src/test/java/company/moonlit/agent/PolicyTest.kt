package company.moonlit.agent

import company.moonlit.agent.policy.Policy
import company.moonlit.agent.policy.RestrictionMapper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PolicyTest {
    private val sample = """
    {
      "kiosk": { "mode": "single_app", "package": "co.passportos.counter", "fallbackUrl": "https://app.passportos.co/device" },
      "requiredApps": [{ "appId": "passport", "minVersionCode": 12 }],
      "restrictions": ["no_factory_reset", "no_safe_boot", "no_usb_file_transfer", "no_add_user", "no_debugging",
                       "no_install_unknown_sources", "no_config_date_time", "no_such_thing"],
      "keyguardDisabled": true, "statusBarDisabled": true, "stayOnWhilePluggedIn": true,
      "systemUpdate": { "type": "windowed", "startMinutes": 120, "endMinutes": 300 },
      "reportLocation": false, "heartbeatSeconds": 60, "pollSeconds": 15,
      "adminUnlockPinHash": "sha256:abc"
    }
    """

    @Test
    fun parsesFullPolicy() {
        val p = Policy.parse(sample)
        assertEquals("co.passportos.counter", p.kiosk?.pkg)
        // kiosk.fallbackUrl is deprecated and ignored (still tolerated in the JSON)
        assertEquals(12L, p.requiredApps.single().minVersionCode)
        assertTrue(p.keyguardDisabled && p.statusBarDisabled && p.stayOnWhilePluggedIn)
        assertEquals("windowed", p.systemUpdate?.type)
        assertEquals(120, p.systemUpdate?.startMinutes)
        assertFalse(p.reportLocation)
        assertEquals(60, p.heartbeatSeconds)
    }

    @Test
    fun emptyPolicyHasSafeDefaults() {
        val p = Policy.parse("{}")
        assertEquals(null, p.kiosk)
        assertFalse(p.keyguardDisabled)
        assertTrue(p.restrictions.isEmpty())
    }

    @Test
    fun mapsRestrictionNamesToUserManagerKeys() {
        val r = RestrictionMapper.map(Policy.parse(sample).restrictions)
        assertEquals(
            listOf(
                "no_factory_reset", "no_safe_boot", "no_usb_file_transfer", "no_add_user",
                "no_debugging_features", // policy alias -> UserManager.DISALLOW_DEBUGGING_FEATURES
                "no_install_unknown_sources", "no_config_date_time",
            ),
            r.valid,
        )
        assertEquals(listOf("no_such_thing"), r.unknown)
    }

    @Test
    fun mappingIsDeduplicatedAndCaseInsensitive() {
        val r = RestrictionMapper.map(listOf("NO_DEBUGGING", "no_debugging_features", "no_debugging"))
        assertEquals(listOf("no_debugging_features"), r.valid)
    }
}
