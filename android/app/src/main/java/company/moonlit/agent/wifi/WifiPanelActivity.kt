package company.moonlit.agent.wifi

import android.app.AlertDialog
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.wifi.WifiManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.Gravity
import android.view.ViewGroup
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.graph
import company.moonlit.agent.kiosk.Brand
import company.moonlit.agent.kiosk.HelpActivity
import company.moonlit.agent.kiosk.Kiosk
import company.moonlit.agent.kiosk.KioskState
import company.moonlit.agent.kiosk.SupportSession
import company.moonlit.agent.net.Connectivity
import company.moonlit.agent.net.NetSnapshot
import company.moonlit.agent.sync.AgentService

/**
 * The agent's own Wi-Fi picker, reachable from the offline banner and the Setup screen. It is the agent's activity, so it can
 * open inside lock task without any allowlist change. Pushed store networks come first, then scan results. Tap to connect;
 * unknown secured networks ask for a password (unless the policy restricts `no_config_wifi`). Passwords are handed to the
 * system Wi-Fi configuration and never stored or logged by the agent.
 */
class WifiPanelActivity : AppCompatActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var list: LinearLayout
    private lateinit var status: TextView
    private lateinit var note: TextView
    private var lastTouch = System.currentTimeMillis()
    private val listener: (NetSnapshot) -> Unit = { handler.post { renderStatus() } }
    private val scanReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            renderList()
        }
    }
    private val idle = object : Runnable {
        override fun run() {
            // Never left open on a store tablet: close after 5 idle minutes.
            if (System.currentTimeMillis() - lastTouch > IDLE_MS) finish() else handler.postDelayed(this, 10_000)
        }
    }

    private val restricted: Boolean get() = graph.policy()?.restrictions?.any { it.trim().lowercase() == "no_config_wifi" } == true

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        graph.network.start()
        val page = Brand.page(this)
        page.gravity = Gravity.START
        val header = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        header.addView(Brand.dot(this, 28).apply { (layoutParams as LinearLayout.LayoutParams).apply { bottomMargin = 0; rightMargin = Brand.dp(this@WifiPanelActivity, 14) } })
        header.addView(Brand.text(this, "Wi-Fi", 28f, face = Brand.SANS_LIGHT, center = false), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(Brand.button(this, "Scan") { scan() }, LinearLayout.LayoutParams(Brand.dp(this, 100), Brand.dp(this, 48)).apply { rightMargin = Brand.dp(this@WifiPanelActivity, 8) })
        header.addView(Brand.button(this, "Back") { finish() }, LinearLayout.LayoutParams(Brand.dp(this, 100), Brand.dp(this, 48)))
        page.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        status = Brand.text(this, "", 17f, Brand.MUTED, center = false).apply { setPadding(0, Brand.dp(this@WifiPanelActivity, 14), 0, Brand.dp(this@WifiPanelActivity, 6)) }
        page.addView(status)
        note = Brand.text(this, "", 15f, Brand.DOT, center = false)
        page.addView(note)
        list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.addView(list, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(this@WifiPanelActivity, 8) })
        page.addView(
            Brand.button(this, "Contact Moonlit") { startActivity(Intent(this, HelpActivity::class.java)) },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(this, 56)).apply { topMargin = Brand.dp(this@WifiPanelActivity, 20) },
        )
        setContentView(Brand.scroll(this, page))
        renderStatus()
        renderList()
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
        lastTouch = System.currentTimeMillis()
        graph.network.addListener(listener)
        androidx.core.content.ContextCompat.registerReceiver(
            this, scanReceiver, IntentFilter(WifiManager.SCAN_RESULTS_AVAILABLE_ACTION), androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        handler.postDelayed(idle, 10_000)
        scan()
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        graph.network.removeListener(listener)
        runCatching { unregisterReceiver(scanReceiver) }
        handler.removeCallbacks(idle)
        super.onPause()
    }

    override fun onUserInteraction() {
        lastTouch = System.currentTimeMillis()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        // Back to the kiosk app unless something else owns the screen.
        if (isFinishing && !graph.store.lostMode && !SupportSession.isActive(this) && !KioskState.agentScreenVisible) {
            runCatching { Kiosk.focus(applicationContext) }
        }
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun scan() {
        runCatching { (applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager).startScan() }
        renderList()
    }

    private fun renderStatus() {
        val s = graph.network.snapshot()
        status.text = Connectivity.describe(s.state, s.ssid)
    }

    @Suppress("DEPRECATION")
    @android.annotation.SuppressLint("MissingPermission")
    private fun renderList() {
        val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        val scan = runCatching { wm.scanResults }.getOrNull().orEmpty().map { Triple(it.SSID.orEmpty(), WifiLogic.securityFromCapabilities(it.capabilities.orEmpty()), it.level) }
        val rows = WifiLogic.panelRows(WifiLogic.fromPanelJson(graph.store.pushedWifiJson), scan)
        val current = graph.network.snapshot().ssid
        list.removeAllViews()
        if (restricted) note.text = "Only the networks set up by Moonlit can be used on this tablet."
        else note.text = ""
        if (rows.isEmpty()) {
            list.addView(Brand.text(this, "No networks found yet. Tap Scan.", 16f, Brand.MUTED, center = false))
            return
        }
        for (r in rows) list.addView(row(r, r.ssid == current))
    }

    private fun row(r: WifiLogic.PanelRow, connected: Boolean): LinearLayout {
        val c = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val p = Brand.dp(this@WifiPanelActivity, 16)
            setPadding(p, Brand.dp(this@WifiPanelActivity, 12), p, Brand.dp(this@WifiPanelActivity, 12))
            background = GradientDrawable().apply { cornerRadius = Brand.dp(this@WifiPanelActivity, 14).toFloat(); setColor(Color.parseColor("#1B1B1B")) }
            setOnClickListener { onTap(r) }
        }
        c.addView(Brand.text(this, r.ssid, 19f, center = false))
        val bits = ArrayList<String>()
        if (r.pushed) bits += "Set up by Moonlit"
        bits += if (r.security == WifiLogic.OPEN) "Open" else "Secured"
        if (r.rssi != null) bits += "Signal " + "▂▄▆█".take(WifiLogic.bars(r.rssi).coerceAtLeast(1))
        if (connected) bits += "Connected"
        c.addView(Brand.text(this, bits.joinToString(" · "), 14f, if (connected) Brand.DOT else Brand.MUTED, center = false))
        c.layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = Brand.dp(this@WifiPanelActivity, 8) }
        return c
    }

    private fun onTap(r: WifiLogic.PanelRow) {
        lastTouch = System.currentTimeMillis()
        val wifi = graph.wifi
        // Anything already configured (pushed by Moonlit, or entered earlier) just reconnects.
        if (wifi.connectConfigured(r.ssid)) {
            note.text = "Connecting to ${r.ssid}…"
            return
        }
        if (r.pushed) {
            note.text = "This network is not set up on the tablet yet. Syncing with Moonlit…"
            AgentService.requestSync(this)
            return
        }
        if (restricted) {
            note.text = "Wi-Fi changes are turned off for this tablet. Ask Moonlit to add this network."
            return
        }
        if (r.security == WifiLogic.OPEN) {
            connect(r, null)
        } else {
            askPassword(r)
        }
    }

    private fun askPassword(r: WifiLogic.PanelRow) {
        val input = EditText(this).apply {
            hint = "Password"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            val p = Brand.dp(this@WifiPanelActivity, 16)
            setPadding(p, p, p, p)
        }
        AlertDialog.Builder(this)
            .setTitle(r.ssid)
            .setView(input)
            .setPositiveButton("Connect") { _, _ ->
                val pw = input.text.toString()
                input.text.clear()
                if (!WifiLogic.validPassword(pw)) {
                    note.text = "That password does not look right (8 to 63 characters)."
                } else {
                    connect(r, pw)
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun connect(r: WifiLogic.PanelRow, password: String?) {
        val ok = graph.wifi.addAndConnect(r.ssid, r.security, password)
        note.text = if (ok) "Connecting to ${r.ssid}…" else "Could not connect to ${r.ssid}."
    }

    private companion object {
        const val IDLE_MS = 5 * 60_000L
    }
}
