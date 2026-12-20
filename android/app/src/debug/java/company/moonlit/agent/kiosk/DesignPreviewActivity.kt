package company.moonlit.agent.kiosk

import android.content.Intent
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.graph

/** Debug only. `adb shell am start -n company.moonlit.agent/.kiosk.DesignPreviewActivity --es screen device|drawer|pin` */
class DesignPreviewActivity : AppCompatActivity() {
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        recreate()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val s = graph.store
        s.assetTag = "ML-0001"
        s.deviceName = "ML-0001"
        s.lastHeartbeatAt = System.currentTimeMillis() - 90_000
        Ui.systemBars(this, true)
        when (intent.getStringExtra("screen")) {
            "drawer" -> {
                val v = DrawerView(this, {}, { _, _ -> }, {}, {})
                setContentView(v.view)
                v.render(System.currentTimeMillis())
            }
            "pin" -> {
                // A sample (unusable) store code, so the keypad shows instead of "no code".
                val b64 = { n: Int -> java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(n)) }
                s.supportCodesJson = org.json.JSONArray().put(org.json.JSONObject().put("id", "sample").put("label", "Sample").put("role", "store")
                    .put("alg", "pbkdf2-sha256").put("iterations", 100000).put("salt", b64(16)).put("hash", b64(32))).toString()
                startActivity(Intent(this, PinActivity::class.java).putExtra(PinActivity.EXTRA_PURPOSE, intent.getStringExtra("purpose") ?: PinActivity.PURPOSE_DRAWER))
                finish()
            }
            else -> {
                val v = DevicePageView(this, {}, {}, {}, {}, {}, {})
                setContentView(v.view)
                v.refresh()
            }
        }
    }
}
