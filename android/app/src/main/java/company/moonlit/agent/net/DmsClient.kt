package company.moonlit.agent.net

import company.moonlit.agent.commands.AckResult
import company.moonlit.agent.commands.Acker
import company.moonlit.agent.commands.Command
import company.moonlit.agent.identity.AgentAuth
import company.moonlit.agent.identity.Signer
import company.moonlit.agent.kiosk.KioskApp
import company.moonlit.agent.util.AgentStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

open class DmsException(val httpCode: Int, message: String) : IOException(message)

/** 429 RATE_LIMITED, e.g. more than 5 help requests per hour. */
class RateLimitedException(message: String) : DmsException(429, message)

/**
 * 401 from an authenticated call. Only `error.code == "AGENT_REVOKED"` means the server revoked, released or retired
 * this agent; every other 401 (UNAUTHENTICATED, clock skew, a middlebox) is transient.
 */
class UnauthorizedException(message: String, val code: String? = null) : DmsException(401, message) {
    val revoked: Boolean get() = code == AGENT_REVOKED

    companion object {
        const val AGENT_REVOKED = "AGENT_REVOKED"
    }
}

data class RegisterResult(val agentDeviceId: String, val deviceId: String?, val assetTag: String?, val deviceName: String?, val pollSeconds: Int, val heartbeatSeconds: Int)
/** `GET /agent/v1/policy`: the policy plus the support PIN verifier (absent means the support exit is disabled). */
data class PolicyFetch(
    val version: Long,
    val policy: JSONObject,
    val supportPin: JSONObject?,
    val kioskApp: KioskApp? = null,
    val supportPins: org.json.JSONArray? = null,
    /** `wifiNetworks` from the policy response; null when the server did not send the field. Contains passwords: never store or log. */
    val wifiNetworks: org.json.JSONArray? = null,
    val supportEmail: String? = null,
    val supportPhone: String? = null,
    /** `device` from the policy response (agent >= 1.4.1): the MyMoonlit device id, asset tag and serial. */
    val deviceId: String? = null,
    val deviceAssetTag: String? = null,
    val deviceSerial: String? = null,
    /** `fullUnlock` from the policy response (agent >= 1.5.0): present and true only for a demo unit with the flag on. */
    val fullUnlock: Boolean = false,
)
data class HeartbeatResult(val policyVersion: Long?, val commands: List<Command>, val kioskAppVersionCode: Long? = null, val liveUntil: Long? = null)
data class CommandsResult(val commands: List<Command>, val liveUntil: Long?)
data class HelpResult(val id: String?, val serverTime: Long?)
data class AppRelease(val url: String, val sha256: String, val versionCode: Long, val packageName: String, val signingCertSha256: String)

class DmsClient(
    private val store: AgentStore,
    private val auth: AgentAuth,
    private val signer: Signer,
    private val http: OkHttpClient = defaultHttp(),
) : Acker {

    // ---- unauthenticated ----

    suspend fun register(dmsUrl: String, enrollToken: String, hardware: JSONObject, agentVersion: String): RegisterResult {
        val body = JSONObject()
            .put("enrollToken", enrollToken)
            .put("publicKeyJwk", signer.publicJwk())
            .put("agentVersion", agentVersion)
            .put("hardware", hardware)
            .toString().toByteArray()
        val req = Request.Builder().url("$dmsUrl/agent/v1/register")
            .post(body.toRequestBody(JSON)).header("Cache-Control", "no-store").build()
        val json = call(req, authenticated = false)
        return RegisterResult(
            agentDeviceId = json.getString("agentDeviceId"),
            deviceId = json.optString("deviceId").ifEmpty { null },
            assetTag = json.optString("assetTag").ifEmpty { null },
            deviceName = (json.optString("deviceName").ifEmpty { json.optString("name") }).ifEmpty { null },
            pollSeconds = json.optInt("pollSeconds", 15),
            heartbeatSeconds = json.optInt("heartbeatSeconds", 60),
        )
    }

    // ---- authenticated ----

    suspend fun heartbeat(telemetry: JSONObject): HeartbeatResult {
        val json = signedPost("/agent/v1/heartbeat", JSONObject().put("telemetry", telemetry))
        return HeartbeatResult(
            policyVersion = if (json.has("policyVersion")) json.optLong("policyVersion") else null,
            commands = Command.parseList(json.optJSONArray("commands")),
            kioskAppVersionCode = json.optLong("kioskAppVersionCode", 0).takeIf { it > 0 },
            liveUntil = json.optLong("liveUntil", 0).takeIf { it > 0 },
        )
    }

    suspend fun commands(): List<Command> = commandsWithLive().commands

    suspend fun commandsWithLive(): CommandsResult {
        val json = signedGet("/agent/v1/commands")
        return CommandsResult(Command.parseList(json.optJSONArray("commands")), json.optLong("liveUntil", 0).takeIf { it > 0 })
    }

    /** `POST /agent/v1/help`. Throws [RateLimitedException] on 429; an IOException that is not a [DmsException] means offline. */
    suspend fun help(category: String, message: String?, contactName: String?, contactPhone: String?): HelpResult {
        val b = JSONObject().put("category", category)
        message?.let { b.put("message", it) }
        contactName?.let { b.put("contactName", it) }
        contactPhone?.let { b.put("contactPhone", it) }
        val json = signedPost("/agent/v1/help", b)
        return HelpResult(json.optString("id").ifEmpty { null }, json.optLong("serverTime", 0).takeIf { it > 0 })
    }

    override suspend fun ack(id: String, status: String, result: JSONObject?, error: String?): AckResult = try {
        val b = JSONObject().put("id", id).put("status", status)
        if (result != null) b.put("result", result)
        if (error != null) b.put("error", error.take(500))
        val json = signedPost("/agent/v1/commands/ack", b)
        AckResult(true, json.optString("status").ifEmpty { null })
    } catch (e: UnauthorizedException) {
        throw e
    } catch (e: IOException) {
        AckResult(false, null)
    }

    suspend fun policy(): PolicyFetch {
        val json = signedGet("/agent/v1/policy")
        val policy = json.optJSONObject("policy") ?: JSONObject()
        val kioskApp = KioskApp.parse(json.optJSONObject("kioskApp") ?: policy.optJSONObject("kioskApp"))
        val support = json.optJSONObject("support")
        return PolicyFetch(
            json.optLong("version", 0), policy, json.optJSONObject("supportPin"), kioskApp, json.optJSONArray("supportPins"),
            wifiNetworks = json.optJSONArray("wifiNetworks"),
            supportEmail = support?.optString("email")?.trim()?.ifEmpty { null },
            supportPhone = support?.optString("phone")?.trim()?.ifEmpty { null },
            deviceId = json.optJSONObject("device")?.optString("id")?.trim()?.ifEmpty { null },
            deviceAssetTag = json.optJSONObject("device")?.optString("assetTag")?.trim()?.ifEmpty { null },
            deviceSerial = json.optJSONObject("device")?.optString("serial")?.trim()?.ifEmpty { null },
            fullUnlock = json.optBoolean("fullUnlock", false),
        )
    }

    /** `GET /agent/v1/device-info`: the read-only details store staff see while the tablet is unlocked. */
    suspend fun deviceInfo(): JSONObject = signedGet("/agent/v1/device-info")

    suspend fun appRelease(appId: String, versionCode: Long): AppRelease {
        val j = signedGet("/agent/v1/apps/" + java.net.URLEncoder.encode(appId, "UTF-8") + "/" + versionCode)
        return AppRelease(
            url = j.getString("url"),
            sha256 = j.getString("sha256"),
            versionCode = j.optLong("versionCode", versionCode),
            packageName = j.getString("packageName"),
            signingCertSha256 = j.getString("signingCertSha256"),
        )
    }

    /** Download to [dest]. The Agent token is attached only when the URL is on the moonlitdms host. */
    suspend fun download(url: String, dest: File, onProgress: ((done: Long, total: Long) -> Unit)? = null) = withContext(Dispatchers.IO) {
        val dms = store.dmsUrl?.toHttpUrlOrNull()
        val target = url.toHttpUrlOrNull() ?: throw IOException("bad download url")
        require(target.isHttps) { "download must be https" }
        val rb = Request.Builder().url(target)
        if (dms != null && dms.host == target.host) {
            rb.header("Authorization", auth.authorization(requireNotNull(store.agentDeviceId), ByteArray(0)))
        }
        http.newCall(rb.build()).execute().use { resp ->
            if (!resp.isSuccessful) throw DmsException(resp.code, "download failed: ${resp.code}")
            val body = resp.body!!
            val total = body.contentLength()
            dest.outputStream().use { out ->
                body.byteStream().use { ins ->
                    val buf = ByteArray(64 * 1024)
                    var done = 0L
                    var lastReport = 0L
                    while (true) {
                        val n = ins.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        done += n
                        val now = System.currentTimeMillis()
                        if (onProgress != null && now - lastReport >= 250) {
                            lastReport = now
                            onProgress(done, total)
                        }
                    }
                    onProgress?.invoke(done, total)
                }
            }
        }
    }

    // ---- plumbing ----

    private suspend fun signedPost(path: String, body: JSONObject): JSONObject =
        authedCall(path, "POST", body.toString().toByteArray())

    private suspend fun signedGet(path: String): JSONObject = authedCall(path, "GET", ByteArray(0))

    private suspend fun authedCall(path: String, method: String, body: ByteArray): JSONObject {
        val base = store.dmsUrl ?: throw IOException("not enrolled")
        val id = store.agentDeviceId ?: throw IOException("not enrolled")
        fun build(): Request {
            val rb = Request.Builder().url(base + path)
                .header("Authorization", auth.authorization(id, body))
                .header("Cache-Control", "no-store")
            return if (method == "GET") rb.get().build() else rb.post(body.toRequestBody(JSON)).build()
        }
        val before = auth.offsetMs
        try {
            return call(build(), authenticated = true).also { store.revoked = false }
        } catch (e: UnauthorizedException) {
            // A 401 caused by a badly wrong tablet clock is recoverable: the response already taught us the
            // server's clock, so retry once with the corrected time. Whatever happens, a 401 never changes
            // enforcement: callers back off (transient) or park the heartbeat (AGENT_REVOKED).
            persistOffset()
            if (!e.revoked && kotlin.math.abs(auth.offsetMs - before) > 30_000) {
                try {
                    return call(build(), authenticated = true).also { store.revoked = false }
                } catch (e2: UnauthorizedException) {
                    if (e2.revoked) store.revoked = true
                    throw e2
                }
            }
            if (e.revoked) store.revoked = true
            throw e
        }
    }

    private fun persistOffset() {
        store.serverOffsetMs = auth.offsetMs
    }

    private suspend fun call(req: Request, authenticated: Boolean): JSONObject = withContext(Dispatchers.IO) {
        http.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            val parsed = runCatching { JSONObject(text) }.getOrNull()
            val root = parsed?.let { unwrap(it) }
            // The server returns serverTime in every response; correct our clock offset from it.
            (parsed?.opt("serverTime") ?: root?.opt("serverTime"))?.let { st ->
                (st as? Number)?.toLong()?.let {
                    auth.applyServerTime(it)
                    if (authenticated && resp.isSuccessful) persistOffset()
                }
            }
            if (resp.code == 429) throw RateLimitedException(errorMessage(parsed) ?: "rate limited")
            if (resp.code == 401) throw UnauthorizedException(errorMessage(parsed) ?: "unauthorized", errorCode(parsed))
            if (!resp.isSuccessful) throw DmsException(resp.code, errorMessage(parsed) ?: "HTTP ${resp.code}")
            root ?: JSONObject()
        }
    }

    /** Accept both bare bodies and the `{ ok, data }` envelope used by the RPC endpoint. */
    private fun unwrap(o: JSONObject): JSONObject =
        if (o.has("ok") && o.optJSONObject("data") != null) o.getJSONObject("data").also {
            if (!it.has("serverTime") && o.has("serverTime")) it.put("serverTime", o.get("serverTime"))
        } else o

    private fun errorCode(o: JSONObject?): String? = o?.optJSONObject("error")?.optString("code")?.ifEmpty { null }

    private fun errorMessage(o: JSONObject?): String? =
        o?.optJSONObject("error")?.optString("message")?.ifEmpty { null } ?: o?.optString("error")?.ifEmpty { null }

    companion object {
        private val JSON = "application/json".toMediaType()

        fun defaultHttp(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()

        @Suppress("unused")
        fun jsonArray(list: List<JSONObject>): JSONArray = JSONArray().also { a -> list.forEach { a.put(it) } }
    }
}
