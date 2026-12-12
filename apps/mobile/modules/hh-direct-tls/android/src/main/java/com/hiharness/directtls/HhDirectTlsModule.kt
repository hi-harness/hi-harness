package com.hiharness.directtls

import android.net.Uri
import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.File
import java.io.IOException
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

private val REDIRECT_STATUSES = setOf(301, 302, 303, 307, 308)
private val SPKI_PATTERN = Regex("^[A-Za-z0-9_-]{43}$")

private fun sha256Base64Url(bytes: ByteArray): String {
  val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
  return Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
}

private fun constantTimeEquals(a: String, b: String): Boolean {
  val ab = a.toByteArray(Charsets.UTF_8)
  val bb = b.toByteArray(Charsets.UTF_8)
  if (ab.size != bb.size) return false
  return MessageDigest.isEqual(ab, bb)
}

private fun buildIsolatedClient(trustMode: String, pinnedFingerprint: String?): OkHttpClient {
  val builder = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .connectionPool(ConnectionPool(4, 2, TimeUnit.MINUTES))
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(30, TimeUnit.SECONDS)
    .writeTimeout(60, TimeUnit.SECONDS)

  if (trustMode == "ca") {
    require(pinnedFingerprint == null) { "CA trust mode must not specify pinnedFingerprint" }
    return builder.build()
  }

  require(trustMode == "pin") { "Unsupported trustMode: $trustMode" }
  require(pinnedFingerprint != null && SPKI_PATTERN.matches(pinnedFingerprint)) {
    "Pin trust mode requires a valid 43-character base64url SHA-256 SPKI fingerprint"
  }

  val pinnedTrustManager = object : X509TrustManager {
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

    override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) {
      throw CertificateException("Client certificates are not supported")
    }

    override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
      if (chain.isNullOrEmpty()) {
        throw CertificateException("Empty server certificate chain")
      }
      val leaf = chain[0]
      val actualPin = sha256Base64Url(leaf.publicKey.encoded)
      if (!constantTimeEquals(actualPin, pinnedFingerprint)) {
        throw CertificateException("SPKI public key fingerprint mismatch")
      }
      leaf.checkValidity()
      // Verify self-signature if leaf is self-issued; OkHttp's default HostnameVerifier
      // independently verifies SAN IP / DNS hostname match.
      if (leaf.subjectX500Principal == leaf.issuerX500Principal) {
        leaf.verify(leaf.publicKey)
      }
    }
  }

  val sslContext = SSLContext.getInstance("TLS")
  sslContext.init(null, arrayOf<TrustManager>(pinnedTrustManager), SecureRandom())
  builder.sslSocketFactory(sslContext.socketFactory, pinnedTrustManager)
  return builder.build()
}

class HhDirectTlsModule : Module() {
  private val trustClients = ConcurrentHashMap<String, OkHttpClient>()
  private val activeCalls = ConcurrentHashMap<String, Call>()
  private val activeSockets = ConcurrentHashMap<String, WebSocket>()

  private fun getClient(trustMode: String, pinnedFingerprint: String?): OkHttpClient {
    val key = "$trustMode::${pinnedFingerprint ?: ""}"
    return trustClients.computeIfAbsent(key) {
      buildIsolatedClient(trustMode, pinnedFingerprint)
    }
  }

  private fun resolveFile(uriOrPath: String): File {
    return if (uriOrPath.startsWith("file://")) {
      File(Uri.parse(uriOrPath).path ?: throw IllegalArgumentException("Invalid file URI"))
    } else {
      File(uriOrPath)
    }
  }

  override fun definition() = ModuleDefinition {
    Name("HhDirectTls")

    Events("onSocketOpen", "onSocketMessage", "onSocketError", "onSocketClose")

    AsyncFunction("request") { options: Map<String, Any?>, promise: Promise ->
      val requestId = options["requestId"] as? String
      val urlString = options["url"] as? String
      val method = (options["method"] as? String)?.uppercase()
      val trustMode = options["trustMode"] as? String
      if (requestId.isNullOrBlank() || urlString.isNullOrBlank() || method.isNullOrBlank() || trustMode.isNullOrBlank()) {
        promise.reject("invalid_request", "Missing required request options", null)
        return@AsyncFunction
      }

      val parsed = try {
        URI(urlString)
      } catch (e: Exception) {
        promise.reject("invalid_url", e.message, e)
        return@AsyncFunction
      }

      val allowLoopbackHttp = (options["allowInsecureLoopbackHttp"] as? Boolean) ?: false
      val scheme = parsed.scheme?.lowercase()
      val host = parsed.host?.lowercase() ?: ""
      val isLoopback = host == "127.0.0.1" || host == "::1" || host == "localhost" || host == "10.0.2.2"
      if (scheme != "https" && !(allowLoopbackHttp && scheme == "http" && isLoopback)) {
        promise.reject("insecure_scheme", "HTTPS is required for direct requests", null)
        return@AsyncFunction
      }

      val pinnedFingerprint = options["pinnedFingerprint"] as? String
      val timeoutMs = ((options["timeoutMs"] as? Number)?.toLong() ?: 15_000L).coerceAtLeast(1_000L)
      val responseType = (options["responseType"] as? String) ?: "text"
      val saveToFileUri = options["saveToFileUri"] as? String

      val baseClient = try {
        getClient(trustMode, pinnedFingerprint)
      } catch (e: Exception) {
        promise.reject("tls_config_error", e.message, e)
        return@AsyncFunction
      }

      val client = baseClient.newBuilder()
        .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .build()

      val reqBuilder = Request.Builder().url(urlString)
      var contentTypeHeader: String? = null
      @Suppress("UNCHECKED_CAST")
      val headers = options["headers"] as? Map<String, Any?>
      headers?.forEach { (k, v) ->
        if (v != null) {
          val str = v.toString()
          reqBuilder.header(k, str)
          if (k.equals("content-type", ignoreCase = true)) contentTypeHeader = str
        }
      }

      val mediaType = (contentTypeHeader ?: "application/octet-stream").toMediaTypeOrNull()
      val bodyFileUri = options["bodyFileUri"] as? String
      val bodyBase64 = options["bodyBase64"] as? String
      val bodyText = options["bodyText"] as? String

      val requestBody: RequestBody? = try {
        when {
          bodyFileUri != null -> resolveFile(bodyFileUri).asRequestBody(mediaType)
          bodyBase64 != null -> Base64.decode(bodyBase64, Base64.DEFAULT).toRequestBody(mediaType)
          bodyText != null -> bodyText.toRequestBody((contentTypeHeader ?: "application/json; charset=utf-8").toMediaTypeOrNull())
          method in listOf("POST", "PUT", "PATCH") -> ByteArray(0).toRequestBody(mediaType)
          else -> null
        }
      } catch (e: Exception) {
        promise.reject("invalid_body", e.message, e)
        return@AsyncFunction
      }

      reqBuilder.method(method, requestBody)
      val call = client.newCall(reqBuilder.build())
      activeCalls[requestId] = call

      call.enqueue(object : Callback {
        private fun rejectFailure(call: Call, e: IOException) {
          if (call.isCanceled()) {
            promise.reject("aborted", "Request aborted", e)
          } else {
            promise.reject("network_error", e.message ?: "Request failed", e)
          }
        }

        override fun onFailure(call: Call, e: IOException) {
          activeCalls.remove(requestId, call)
          rejectFailure(call, e)
        }

        override fun onResponse(call: Call, response: Response) {
          try {
            readResponse(response)
          } catch (e: IOException) {
            // Once headers arrive OkHttp no longer invokes onFailure for a broken body.
            rejectFailure(call, e)
          } finally {
            activeCalls.remove(requestId, call)
          }
        }

        private fun readResponse(response: Response) {
          response.use { res ->
            if (res.code in REDIRECT_STATUSES) {
              promise.reject("redirect_blocked", "HTTP redirects are not allowed for authenticated requests", null)
              return
            }

            val responseHeaders = mutableMapOf<String, String>()
            for (name in res.headers.names()) {
              responseHeaders[name.lowercase()] = res.headers.values(name).joinToString(", ")
            }

            val bytes = res.body?.bytes() ?: ByteArray(0)
            if (saveToFileUri != null) {
              try {
                val dest = resolveFile(saveToFileUri)
                dest.parentFile?.mkdirs()
                dest.writeBytes(bytes)
                promise.resolve(
                  mapOf(
                    "status" to res.code,
                    "headers" to responseHeaders,
                    "savedFileUri" to Uri.fromFile(dest).toString()
                  )
                )
              } catch (e: Exception) {
                promise.reject("file_write_error", e.message, e)
              }
              return
            }

            if (responseType == "base64") {
              promise.resolve(
                mapOf(
                  "status" to res.code,
                  "headers" to responseHeaders,
                  "bodyBase64" to Base64.encodeToString(bytes, Base64.NO_WRAP)
                )
              )
            } else {
              promise.resolve(
                mapOf(
                  "status" to res.code,
                  "headers" to responseHeaders,
                  "bodyText" to String(bytes, Charsets.UTF_8)
                )
              )
            }
          }
        }
      })
    }

    Function("cancelRequest") { requestId: String ->
      activeCalls[requestId]?.cancel()
    }

    AsyncFunction("openSocket") { options: Map<String, Any?>, promise: Promise ->
      val socketId = options["socketId"] as? String
      val urlString = options["url"] as? String
      val trustMode = options["trustMode"] as? String
      if (socketId.isNullOrBlank() || urlString.isNullOrBlank() || trustMode.isNullOrBlank()) {
        promise.reject("invalid_request", "Missing WebSocket options", null)
        return@AsyncFunction
      }

      val parsed = try {
        URI(urlString)
      } catch (e: Exception) {
        promise.reject("invalid_url", e.message, e)
        return@AsyncFunction
      }

      val allowLoopbackWs = (options["allowInsecureLoopbackHttp"] as? Boolean) ?: false
      val scheme = parsed.scheme?.lowercase()
      val host = parsed.host?.lowercase() ?: ""
      val isLoopback = host == "127.0.0.1" || host == "::1" || host == "localhost" || host == "10.0.2.2"
      if (scheme != "wss" && !(allowLoopbackWs && scheme == "ws" && isLoopback)) {
        promise.reject("insecure_scheme", "WSS is required for direct sync", null)
        return@AsyncFunction
      }

      val pinnedFingerprint = options["pinnedFingerprint"] as? String
      val baseClient = try {
        getClient(trustMode, pinnedFingerprint)
      } catch (e: Exception) {
        promise.reject("tls_config_error", e.message, e)
        return@AsyncFunction
      }

      val wsClient = baseClient.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

      val reqBuilder = Request.Builder().url(urlString)
      @Suppress("UNCHECKED_CAST")
      val headers = options["headers"] as? Map<String, Any?>
      headers?.forEach { (k, v) ->
        if (v != null) reqBuilder.header(k, v.toString())
      }

      activeSockets.remove(socketId)?.close(1000, "Replaced")

      val ws = wsClient.newWebSocket(
        reqBuilder.build(),
        object : WebSocketListener() {
          override fun onOpen(webSocket: WebSocket, response: Response) {
            sendEvent("onSocketOpen", mapOf("socketId" to socketId))
          }

          override fun onMessage(webSocket: WebSocket, text: String) {
            sendEvent("onSocketMessage", mapOf("socketId" to socketId, "data" to text))
          }

          override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, reason)
          }

          override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            activeSockets.remove(socketId, webSocket)
            sendEvent("onSocketClose", mapOf("socketId" to socketId, "code" to code, "reason" to reason))
          }

          override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            activeSockets.remove(socketId, webSocket)
            sendEvent(
              "onSocketError",
              mapOf("socketId" to socketId, "message" to (t.message ?: "WebSocket failure"))
            )
            sendEvent(
              "onSocketClose",
              mapOf("socketId" to socketId, "code" to 1006, "reason" to (t.message ?: "WebSocket failure"))
            )
          }
        }
      )

      activeSockets[socketId] = ws
      promise.resolve(true)
    }

    AsyncFunction("sendSocket") { socketId: String, text: String, promise: Promise ->
      val socket = activeSockets[socketId]
      if (socket == null) {
        promise.reject("socket_closed", "WebSocket is not open", null)
        return@AsyncFunction
      }
      val ok = socket.send(text)
      if (ok) promise.resolve(true)
      else promise.reject("socket_send_failed", "Failed to enqueue WebSocket message", null)
    }

    Function("closeSocket") { socketId: String, code: Int?, reason: String? ->
      activeSockets.remove(socketId)?.close(code ?: 1000, reason ?: "")
    }

    Function("clearTrustSessions") {
      activeCalls.values.forEach { it.cancel() }
      activeCalls.clear()
      activeSockets.values.forEach { it.close(1000, "Session cleared") }
      activeSockets.clear()
      trustClients.values.forEach { client ->
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
      }
      trustClients.clear()
    }

    OnDestroy {
      activeCalls.values.forEach { it.cancel() }
      activeCalls.clear()
      activeSockets.values.forEach { it.close(1000, "Module destroyed") }
      activeSockets.clear()
      trustClients.values.forEach { it.connectionPool.evictAll() }
      trustClients.clear()
    }
  }
}
