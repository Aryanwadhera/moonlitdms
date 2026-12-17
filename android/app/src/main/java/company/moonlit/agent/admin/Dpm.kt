package company.moonlit.agent.admin

import android.Manifest
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context

/** Thin access to DevicePolicyManager with this app's admin component. */
class Dpm(private val ctx: Context) {
    val dpm: DevicePolicyManager = ctx.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
    val admin: ComponentName = ComponentName(ctx, MoonlitAdminReceiver::class.java)

    val isOwner: Boolean get() = dpm.isDeviceOwnerApp(ctx.packageName)

    /** Grants the agent's own runtime permissions. Only possible as device owner; failures are ignored per permission. */
    fun grantSelfPermissions() {
        if (!isOwner) return
        val perms = buildList {
            add(Manifest.permission.ACCESS_FINE_LOCATION)
            add(Manifest.permission.ACCESS_COARSE_LOCATION)
            add(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
            add(Manifest.permission.READ_PHONE_STATE)
            add(Manifest.permission.READ_PHONE_NUMBERS)
            add(Manifest.permission.CAMERA)
            add(Manifest.permission.POST_NOTIFICATIONS)
            add("android.permission.SYSTEM_ALERT_WINDOW")
        }
        for (p in perms) grant(ctx.packageName, p)
    }

    fun grant(pkg: String, permission: String): Boolean = try {
        dpm.setPermissionGrantState(admin, pkg, permission, DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED)
    } catch (e: SecurityException) {
        false
    } catch (e: IllegalArgumentException) {
        false
    }
}
