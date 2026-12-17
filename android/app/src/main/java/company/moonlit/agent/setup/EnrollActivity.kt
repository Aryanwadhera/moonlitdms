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
import company.moonlit.agent.kiosk.column
import company.moonlit.agent.kiosk.label
import company.moonlit.agent.sync.AgentService
import kotlinx.coroutines.launch

/**
 * ADB-fallback enrollment: after `dpm set-device-owner`, open the agent and scan the same enrollment QR.
 * Reads dmsUrl and enrollToken from the provisioning JSON (or the bare admin extras), then registers.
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

    private fun initialStatus(): String {
        val s = graph.store
        return when {
            s.unmanaged -> "This device is not managed."
            s.isEnrolled -> "Enrolled. Asset tag: ${s.assetTag ?: "unknown"}"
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
        val extras = ProvisioningParser.parse(text, allowInsecure = BuildConfig.DEBUG)
        if (extras == null) {
            status.text = "That QR is not a Moonlit enrollment code."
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
