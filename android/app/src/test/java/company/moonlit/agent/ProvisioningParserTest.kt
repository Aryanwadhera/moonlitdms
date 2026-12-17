package company.moonlit.agent

import company.moonlit.agent.setup.ProvisioningParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProvisioningParserTest {
    @Test
    fun parsesFullProvisioningJsonWithObjectExtras() {
        val json = """
        {
          "android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME": "company.moonlit.agent/.admin.MoonlitAdminReceiver",
          "android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION": "https://dms.example/agent.apk",
          "android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM": "abc",
          "android.app.extra.PROVISIONING_SKIP_ENCRYPTION": false,
          "android.app.extra.PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED": true,
          "android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE": { "dmsUrl": "https://x.convex.site/", "enrollToken": "tok" }
        }"""
        val e = ProvisioningParser.parse(json)!!
        assertEquals("https://x.convex.site", e.dmsUrl)
        assertEquals("tok", e.enrollToken)
    }

    @Test
    fun parsesExtrasGivenAsJsonString() {
        val inner = "{\\\"dmsUrl\\\":\\\"https://x.convex.site\\\",\\\"enrollToken\\\":\\\"t2\\\"}"
        val e = ProvisioningParser.parse("{\"android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE\":\"$inner\"}")!!
        assertEquals("t2", e.enrollToken)
    }

    @Test
    fun parsesBareExtras() {
        assertEquals("t3", ProvisioningParser.parse("""{"dmsUrl":"https://a.b","enrollToken":"t3"}""")!!.enrollToken)
    }

    @Test
    fun rejectsInsecureUrlUnlessAllowed() {
        val s = """{"dmsUrl":"http://10.0.0.2:3211","enrollToken":"t"}"""
        assertNull(ProvisioningParser.parse(s))
        assertEquals("http://10.0.0.2:3211", ProvisioningParser.parse(s, allowInsecure = true)!!.dmsUrl)
    }

    @Test
    fun rejectsMissingFieldsAndGarbage() {
        assertNull(ProvisioningParser.parse("""{"dmsUrl":"https://a.b"}"""))
        assertNull(ProvisioningParser.parse("not json"))
        assertNull(ProvisioningParser.parse("""{"android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE":{}}"""))
    }
}
