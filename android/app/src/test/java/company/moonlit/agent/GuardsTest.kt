package company.moonlit.agent

import company.moonlit.agent.commands.PackageGuard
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
}
