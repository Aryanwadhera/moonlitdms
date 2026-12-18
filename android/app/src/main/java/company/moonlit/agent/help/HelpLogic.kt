package company.moonlit.agent.help

import company.moonlit.agent.net.DmsException
import company.moonlit.agent.net.HelpResult
import company.moonlit.agent.net.RateLimitedException
import company.moonlit.agent.net.UnauthorizedException
import company.moonlit.agent.util.AgentStore
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

/** "Contact Moonlit" request; the fields match `POST /agent/v1/help`. */
data class HelpRequest(val category: String, val message: String?, val contactName: String?, val contactPhone: String?) {
    fun toJson(): JSONObject {
        val o = JSONObject().put("category", category)
        message?.let { o.put("message", it) }
        contactName?.let { o.put("contactName", it) }
        contactPhone?.let { o.put("contactPhone", it) }
        return o
    }

    companion object {
        fun fromJson(o: JSONObject): HelpRequest? {
            val cat = o.optString("category")
            if (cat !in HelpLogic.CATEGORIES.map { it.first }) return null
            return HelpRequest(cat, o.optString("message").ifEmpty { null }, o.optString("contactName").ifEmpty { null }, o.optString("contactPhone").ifEmpty { null })
        }
    }
}

/** What happened to a submitted request. */
enum class HelpOutcome { SENT, QUEUED, QUEUE_FULL, RATE_LIMITED, FAILED }

object HelpLogic {
    /** Wire value to chip label, in screen order. */
    val CATEGORIES = listOf("device" to "Device", "app" to "App", "network" to "Internet", "other" to "Other")
    const val MAX_QUEUED = 3
    const val MAX_MESSAGE = 1000
    const val MAX_NAME = 80
    const val MAX_PHONE = 40

    const val SENT_TEXT = "Sent. Moonlit has been notified."
    const val QUEUED_TEXT = "No internet right now. Your request is saved and will be sent as soon as the tablet is back online."
    const val QUEUE_FULL_TEXT = "Three requests are already waiting for a connection. Please try again once the tablet is online."
    const val RATE_LIMITED_TEXT = "You have sent a few requests already. Moonlit has them, so please wait a little before sending another."
    const val FAILED_TEXT = "Could not send right now. Please try again in a moment."

    fun message(o: HelpOutcome): String = when (o) {
        HelpOutcome.SENT -> SENT_TEXT
        HelpOutcome.QUEUED -> QUEUED_TEXT
        HelpOutcome.QUEUE_FULL -> QUEUE_FULL_TEXT
        HelpOutcome.RATE_LIMITED -> RATE_LIMITED_TEXT
        HelpOutcome.FAILED -> FAILED_TEXT
    }

    /** Trims and caps the free text; blank fields become null. An unknown category becomes "other". */
    fun build(category: String, message: String?, name: String?, phone: String?): HelpRequest {
        fun clean(s: String?, max: Int) = s?.trim()?.take(max)?.takeIf { it.isNotEmpty() }
        val cat = if (CATEGORIES.any { it.first == category }) category else "other"
        return HelpRequest(cat, clean(message, MAX_MESSAGE), clean(name, MAX_NAME), clean(phone, MAX_PHONE))
    }

    /** True for a failure that means "no connection" (not a server answer), so the request is queued. */
    fun isOffline(t: Throwable): Boolean = t is IOException && t !is DmsException

    fun parseQueue(json: String?): List<HelpRequest> {
        if (json.isNullOrEmpty()) return emptyList()
        val a = runCatching { JSONArray(json) }.getOrNull() ?: return emptyList()
        return (0 until a.length()).mapNotNull { a.optJSONObject(it)?.let(HelpRequest::fromJson) }.take(MAX_QUEUED)
    }

    fun queueToJson(q: List<HelpRequest>): String? {
        if (q.isEmpty()) return null
        val a = JSONArray()
        q.take(MAX_QUEUED).forEach { a.put(it.toJson()) }
        return a.toString()
    }

    /** Appends [r] unless [MAX_QUEUED] are already waiting. Returns the new queue, or null when full. */
    fun enqueue(q: List<HelpRequest>, r: HelpRequest): List<HelpRequest>? = if (q.size >= MAX_QUEUED) null else q + r

    /** Support contact lines for the form, from the policy's `support`. Empty when neither is set. */
    fun contactLines(email: String?, phone: String?): List<String> = buildList {
        email?.takeIf { it.isNotBlank() }?.let { add("Email: $it") }
        phone?.takeIf { it.isNotBlank() }?.let { add("Phone: $it") }
    }
}

/** Sends help requests and keeps the offline queue (in the Store, max 3). Requests hold what the person typed; nothing is logged. */
class HelpSender(private val client: HelpApi, private val store: AgentStore) {
    fun interface HelpApi {
        suspend fun help(category: String, message: String?, contactName: String?, contactPhone: String?): HelpResult
    }

    constructor(client: company.moonlit.agent.net.DmsClient, store: AgentStore) : this(HelpApi { c, m, n, p -> client.help(c, m, n, p) }, store)

    @Synchronized
    private fun queue(): List<HelpRequest> = HelpLogic.parseQueue(store.helpQueueJson)

    @Synchronized
    private fun saveQueue(q: List<HelpRequest>) {
        store.helpQueueJson = HelpLogic.queueToJson(q)
    }

    suspend fun submit(r: HelpRequest): HelpOutcome = try {
        client.help(r.category, r.message, r.contactName, r.contactPhone)
        HelpOutcome.SENT
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: RateLimitedException) {
        HelpOutcome.RATE_LIMITED
    } catch (e: Exception) {
        if (HelpLogic.isOffline(e)) {
            val next = synchronized(this) { HelpLogic.enqueue(queue(), r)?.also { saveQueue(it) } }
            if (next == null) HelpOutcome.QUEUE_FULL else HelpOutcome.QUEUED
        } else {
            HelpOutcome.FAILED
        }
    }

    val pending: Int get() = queue().size

    /**
     * Sends what is queued, oldest first. Stops at the first rate limit or connection failure (the rest stay queued). A request
     * the server rejects outright (4xx other than 401/429) is dropped so it cannot block the queue.
     */
    suspend fun flush() {
        while (true) {
            val first = queue().firstOrNull() ?: return
            try {
                client.help(first.category, first.message, first.contactName, first.contactPhone)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: RateLimitedException) {
                return
            } catch (e: UnauthorizedException) {
                return
            } catch (e: DmsException) {
                if (e.httpCode !in 400..499) return
                store.recordError("help.dropped")
            } catch (e: Exception) {
                return
            }
            synchronized(this) { saveQueue(queue().drop(1)) }
        }
    }
}
