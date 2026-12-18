package company.moonlit.agent.kiosk

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.graph
import company.moonlit.agent.help.HelpLogic
import company.moonlit.agent.help.HelpOutcome
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * "Contact Moonlit": category chips, an optional message, optional name and phone, Send. Posts to `POST /agent/v1/help`;
 * with no connection the request is queued (max 3) and sent when the tablet is back online.
 */
class HelpActivity : AppCompatActivity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var category = HelpLogic.CATEGORIES.first().first
    private val chips = LinkedHashMap<String, Button>()
    private lateinit var message: EditText
    private lateinit var name: EditText
    private lateinit var phone: EditText
    private lateinit var status: TextView
    private lateinit var send: Button
    private var done = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val page = Brand.page(this)
        page.gravity = Gravity.START
        page.addView(Brand.text(this, "Contact Moonlit", 28f, face = Brand.SANS_LIGHT, center = false))
        page.addView(Brand.text(this, "What do you need help with?", 16f, Brand.MUTED, center = false).apply { setPadding(0, Brand.dp(this@HelpActivity, 6), 0, Brand.dp(this@HelpActivity, 12)) })

        val chipRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        for ((wire, label) in HelpLogic.CATEGORIES) {
            val b = Brand.button(this, label) { select(wire) }
            chips[wire] = b
            chipRow.addView(b, LinearLayout.LayoutParams(0, Brand.dp(this, 52), 1f).apply { rightMargin = Brand.dp(this@HelpActivity, 8) })
        }
        page.addView(chipRow, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        message = field("Message (optional)", multiline = true)
        name = field("Your name (optional)")
        phone = field("Phone (optional)", phone = true)
        for (f in listOf(message, name, phone)) {
            page.addView(f, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = Brand.dp(this@HelpActivity, 12) })
        }

        status = Brand.text(this, "", 17f, Brand.DOT, center = false).apply { setPadding(0, Brand.dp(this@HelpActivity, 12), 0, 0) }
        page.addView(status)
        val pending = graph.help.pending
        if (pending > 0) status.text = "$pending request(s) waiting for a connection."

        send = Brand.button(this, "Send", primary = true) { submit() }
        page.addView(send, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(this, 64)).apply { topMargin = Brand.dp(this@HelpActivity, 16) })
        page.addView(Brand.button(this, "Cancel") { finish() }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Brand.dp(this, 52)).apply { topMargin = Brand.dp(this@HelpActivity, 10) })

        val lines = HelpLogic.contactLines(graph.store.supportEmail, graph.store.supportPhone)
        if (lines.isNotEmpty()) {
            page.addView(Brand.text(this, "You can also reach Moonlit directly", 14f, Brand.MUTED, center = false).apply { setPadding(0, Brand.dp(this@HelpActivity, 20), 0, Brand.dp(this@HelpActivity, 4)) })
            for (l in lines) page.addView(Brand.text(this, l, 17f, center = false))
        }
        setContentView(Brand.scroll(this, page))
        select(category)
    }

    private fun field(hint: String, multiline: Boolean = false, phone: Boolean = false): EditText = EditText(this).apply {
        this.hint = hint
        setHintTextColor(Brand.MUTED)
        setTextColor(Color.WHITE)
        textSize = 17f
        typeface = Brand.SANS
        val p = Brand.dp(this@HelpActivity, 14)
        setPadding(p, p, p, p)
        background = GradientDrawable().apply { cornerRadius = Brand.dp(this@HelpActivity, 12).toFloat(); setColor(Color.parseColor("#1B1B1B")) }
        inputType = when {
            multiline -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            phone -> InputType.TYPE_CLASS_PHONE
            else -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_WORDS
        }
        if (multiline) {
            minLines = 3
            maxLines = 6
            gravity = Gravity.TOP
        }
    }

    private fun select(wire: String) {
        category = wire
        for ((k, b) in chips) {
            val on = k == wire
            b.background = GradientDrawable().apply {
                cornerRadius = Brand.dp(this@HelpActivity, 14).toFloat()
                setColor(if (on) Brand.DOT else Color.parseColor("#2A2A2A"))
            }
            b.setTextColor(if (on) Color.parseColor("#06121F") else Color.WHITE)
        }
    }

    private fun submit() {
        if (done) {
            finish()
            return
        }
        val req = HelpLogic.build(category, message.text.toString(), name.text.toString(), phone.text.toString())
        send.isEnabled = false
        status.setTextColor(Brand.DOT)
        status.text = "Sending…"
        scope.launch {
            val outcome = graph.help.submit(req)
            status.text = HelpLogic.message(outcome)
            status.setTextColor(if (outcome == HelpOutcome.SENT || outcome == HelpOutcome.QUEUED) Brand.DOT else Brand.WARN)
            if (outcome == HelpOutcome.SENT || outcome == HelpOutcome.QUEUED) {
                done = true
                send.text = "Done"
            }
            send.isEnabled = true
        }
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        super.onPause()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
