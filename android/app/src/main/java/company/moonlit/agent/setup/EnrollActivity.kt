package company.moonlit.agent.setup

import android.os.Bundle
import android.widget.Button
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.graph
import company.moonlit.agent.kiosk.SupportSession
import company.moonlit.agent.kiosk.column
import company.moonlit.agent.kiosk.label
import company.moonlit.agent.sync.AgentService
import kotlinx.coroutines.launch

/**
 * ADB-fallback enrollment: after `dpm set-device-owner`, open the agent (HOME screen, "Enroll this device") and scan
 * the same enrollment QR. Reads dmsUrl and enrollToken from the provisioning JSON (or the bare admin extras), then
 * registers. NOT exported: it is reached only from [company.moonlit.agent.kiosk.HomeActivity] and the support screen.
 * It refuses any device that already has an agentDeviceId, except a revoked one with an active support session.
 */
class EnrollActivity : AppCompatActivity() {
    private lateinit var status: TextView
    private lateinit var scanButton: Button

    private val scanner = registerForActivityResult(ScanContract()) { result ->
        val text = result.contents ?: return@registerForActivityResult
        handleScan(text)
    }

    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) launchScan() else status.text = "Camera permission is needed to scan the QR."
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!canEnroll()) {
            // Registered devices are never re-enrolled from here (hijack protection). See EnrollGate.
            val col = column()
            col.addView(label("Moonlit Agent", 28f))
            col.addView(label(initialStatus()))
            setContentView(col)
            return
        }
        val col = column()
        col.addView(label("Moonlit Agent", 28f))
        status = label(initialStatus())
        col.addView(status)
        scanButton = Button(this).apply {
            text = "Scan enrollment QR"
            setOnClickListener { cameraPermission.launch(android.Manifest.permission.CAMERA) }
        }
        col.addView(scanButton)
        setContentView(col)
    }

    private fun canEnroll(): Boolean {
        val s = graph.store
        return EnrollGate.allowed(s.isRegistered, s.revoked, SupportSession.isActive(this), viaProvisioning = false)
    }

    private fun initialStatus(): String {
        val s = graph.store
        return when {
            !canEnroll() && s.revoked -> "Needs re-enrollment.\nOpen the support screen with the support PIN, then choose Re-enroll."
            !canEnroll() -> "Enrolled. Asset tag: ${s.assetTag ?: "unknown"}\nThis device is already registered and cannot be enrolled again here."
            s.isRegistered -> "Needs re-enrollment. Scan the new enrollment QR from MyMoonlit."
            !graph.dpm.isOwner && !BuildConfig.DEBUG ->
                "Not device owner. On a freshly reset tablet run:\nadb shell dpm set-device-owner company.moonlit.agent/.admin.MoonlitAdminReceiver"
            else -> "Scan the enrollment QR from MyMoonlit."
        }
    }

    private fun launchScan() {
        scanner.launch(
            ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt("Scan the Moonlit enrollment QR").setBeepEnabled(false).setOrientationLocked(false),
        )
    }

    private fun handleScan(text: String) {
        if (!canEnroll()) {
            status.text = "This device is already registered; enrollment refused."
            return
        }
        val extras = ProvisioningParser.parse(text, allowInsecure = BuildConfig.DEBUG)
        if (extras == null) {
            status.text = "That QR is not a Moonlit enrollment code for an allowed server."
            return
        }
        if (!graph.dpm.isOwner && !BuildConfig.DEBUG) {
            status.text = "Not device owner; enrollment refused. Set the device owner first (see README)."
            return
        }
        scanButton.isEnabled = false
        status.text = "Registering..."
        lifecycleScope.launch {
            try {
                val r = Enroller.enroll(applicationContext, extras.dmsUrl, extras.enrollToken)
                status.text = "Enrolled.\nAsset tag: ${r.assetTag ?: "unassigned"}"
                AgentService.start(applicationContext)
            } catch (e: Exception) {
                status.text = "Enrollment failed: ${(e.message ?: e.javaClass.simpleName).take(120)}"
                scanButton.isEnabled = true
            }
        }
    }
}
