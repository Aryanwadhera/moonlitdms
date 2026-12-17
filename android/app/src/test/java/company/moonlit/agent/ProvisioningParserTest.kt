package company.moonlit.agent

import company.moonlit.agent.setup.DmsHosts
import company.moonlit.agent.setup.ProvisioningParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProvisioningParserTest {
    private val hosts = setOf("x.convex.site", "a.b")

    private fun parse(s: String, insecure: Boolean = false) = ProvisioningParser.parse(s, insecure, hosts)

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
        val e = parse(json)!!
        assertEquals("https://x.convex.site", e.dmsUrl)
        assertEquals("tok", e.enrollToken)
    }

    @Test
    fun parsesExtrasGivenAsJsonString() {
        val inner = "{\\\"dmsUrl\\\":\\\"https://x.convex.site\\\",\\\"enrollToken\\\":\\\"t2\\\"}"
        val e = parse("{\"android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE\":\"$inner\"}")!!
        assertEquals("t2", e.enrollToken)
    }

    @Test
    fun parsesBareExtras() {
        assertEquals("t3", parse("""{"dmsUrl":"https://a.b","enrollToken":"t3"}""")!!.enrollToken)
    }

    @Test
    fun rejectsInsecureUrlUnlessAllowed() {
        val s = """{"dmsUrl":"http://a.b:3211","enrollToken":"t"}"""
        assertNull(parse(s))
        assertEquals("http://a.b:3211", parse(s, insecure = true)!!.dmsUrl)
    }

    @Test
    fun rejectsMissingFieldsAndGarbage() {
        assertNull(parse("""{"dmsUrl":"https://a.b"}"""))
        assertNull(parse("not json"))
        assertNull(parse("""{"android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE":{}}"""))
    }

    @Test
    fun pinsDmsUrlToTheAllowlist() {
        assertNull(parse("""{"dmsUrl":"https://evil.example","enrollToken":"t"}"""))
        assertNull(parse("""{"dmsUrl":"https://x.convex.site.evil.example","enrollToken":"t"}"""))
        assertNull(parse("""{"dmsUrl":"https://evil.example/x.convex.site","enrollToken":"t"}"""))
        assertNull(parse("""{"dmsUrl":"https://x.convex.site@evil.example","enrollToken":"t"}"""))
        assertNull(parse("""{"dmsUrl":"https://x.convex.site:evil@evil.example","enrollToken":"t"}"""))
        assertNull(parse("""{"dmsUrl":"https://user@x.convex.site","enrollToken":"t"}"""))
        assertNull(parse("""{"dmsUrl":"https://x.convex.site/path","enrollToken":"t"}"""))
        assertNull(parse("""{"dmsUrl":"https://x.convex.site?next=evil","enrollToken":"t"}"""))
        assertEquals("https://x.convex.site", parse("""{"dmsUrl":"HTTPS://X.Convex.Site/","enrollToken":"t"}""")!!.dmsUrl)
    }

    @Test
    fun allowlistAppliesToTheProvisioningExtrasToo() {
        val evil = """{"android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE":{"dmsUrl":"https://evil.example","enrollToken":"t"}}"""
        assertNull(parse(evil))
        // A malicious extras object must not be rescued by a valid-looking root object.
        assertNull(parse("""{"dmsUrl":"https://evil.example","enrollToken":"t"}"""))
    }

    @Test
    fun emptyAllowlistRejectsEverything() {
        assertNull(ProvisioningParser.parse("""{"dmsUrl":"https://x.convex.site","enrollToken":"t"}""", false, emptySet()))
    }

    @Test
    fun hostListParsing() {
        assertEquals(setOf("a.b", "c.d"), DmsHosts.parseList(" A.b , c.d,, "))
    }
}
