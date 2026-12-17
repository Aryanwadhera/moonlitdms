package company.moonlit.agent.admin

import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.os.Bundle

/**
 * Android 10+ asks the DPC which provisioning mode it wants (ACTION_GET_PROVISIONING_MODE).
 * Moonlit tablets are always fully managed devices, with the education screens skipped.
 */
class GetProvisioningModeActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        finishOk {
            it.putExtra(DevicePolicyManager.EXTRA_PROVISIONING_MODE, DevicePolicyManager.PROVISIONING_MODE_FULLY_MANAGED_DEVICE)
            it.putExtra(DevicePolicyManager.EXTRA_PROVISIONING_SKIP_EDUCATION_SCREENS, true)
        }
    }
}

/**
 * Android 10+/12+ ACTION_ADMIN_POLICY_COMPLIANCE: the DPC must bring the device into compliance before
 * setup finishes. Moonlit applies policy after enrollment (once it has network), so this accepts immediately.
 */
class AdminPolicyComplianceActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Dpm(this).grantSelfPermissions()
        finishOk()
    }
}
