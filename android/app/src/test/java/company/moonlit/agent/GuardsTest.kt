package company.moonlit.agent

import company.moonlit.agent.commands.PackageGuard
import company.moonlit.agent.kiosk.WebGuard
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GuardsTest {
    private val self = "company.moonlit.agent"
    private val none: (String) -> Boolean = { false }

    @Test
    fun packageGuardRefusesSelfSystemAndGarbage() {
        assertNull(PackageGuard.refusal("co.passportos.counter", self, true, none))
        assertNotNull(PackageGuard.refusal(self, self, true, none))
        assertNotNull(PackageGuard.refusal(self, self, false, none))
        assertNotNull(PackageGuard.refusal("com.android.settings", self, true) { it == "com.android.settings" })
        assertNotNull(PackageGuard.refusal("", self, true, none))
        assertNotNull(PackageGuard.refusal("nodots", self, true, none))
        assertNotNull(PackageGuard.refusal("a.b; rm -rf", self, true, none))
        assertNotNull(PackageGuard.refusal("a.".repeat(200) + "b", self, true, none))
    }

    @Test
    fun clearDataMayTargetNonAgentPackages() {
        assertNull(PackageGuard.refusal("com.android.settings", self, requireNonSystem = false) { true })
    }

    @Test
    fun webViewStaysOnTheFallbackHost() {
        val host = WebGuard.allowedHost("https://app.passportos.co/device")
        assertEquals("app.passportos.co", host)
        assertTrue(WebGuard.isAllowed(host, "https://app.passportos.co/other?x=1"))
        assertTrue(WebGuard.isAllowed(host, "https://APP.passportos.co/x"))
        assertFalse(WebGuard.isAllowed(host, "https://evil.example/"))
        assertFalse(WebGuard.isAllowed(host, "https://app.passportos.co.evil.example/"))
        assertFalse(WebGuard.isAllowed(host, "https://app.passportos.co@evil.example/"))
        assertFalse(WebGuard.isAllowed(host, "http://app.passportos.co/"))
        assertFalse(WebGuard.isAllowed(host, "intent://app.passportos.co/#Intent;end"))
        assertFalse(WebGuard.isAllowed(host, "file:///sdcard/x.html"))
        assertFalse(WebGuard.isAllowed(host, "javascript:alert(1)"))
        assertFalse(WebGuard.isAllowed(null, "https://app.passportos.co/"))
    }

    @Test
    fun fallbackUrlMustBeHttps() {
        assertNull(WebGuard.allowedHost("http://app.passportos.co/"))
        assertNull(WebGuard.allowedHost("file:///x"))
        assertNull(WebGuard.allowedHost(null))
        assertNull(WebGuard.allowedHost("not a url"))
    }
}
