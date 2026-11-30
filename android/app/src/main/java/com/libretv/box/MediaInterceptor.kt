package com.libretv.box

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.Charset

/**
 * 原生直连视频源，绕过网页跨域（CORS）限制。
 *
 * 不少视频源的 m3u8 / 分片没有返回跨域头，浏览器里的 hls.js 读不到，只能靠服务器中转；
 * 本 App 改为在设备上由原生代码直接请求，再补上跨域头交还给网页——
 * 视频流量全部走电视自己的网络，不经过 VPS。
 *
 * 只接管「跨域 + GET + 非图片/样式/脚本」的子资源请求，其余仍由 WebView 自己处理。
 */
class MediaInterceptor(private val serverHost: () -> String?) {

    private val skipExt = listOf(
        ".js", ".css", ".woff", ".woff2", ".ttf", ".otf",
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".avif",
    )

    fun intercept(req: WebResourceRequest): WebResourceResponse? {
        if (req.isForMainFrame || !req.method.equals("GET", ignoreCase = true)) return null
        val uri = req.url
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host ?: return null
        if (host.equals(serverHost(), ignoreCase = true)) return null

        val headers = req.requestHeaders ?: emptyMap()
        val accept = headers.entries.firstOrNull { it.key.equals("Accept", true) }?.value.orEmpty()
        if (accept.contains("image/") || accept.contains("text/css") || accept.contains("text/html")) return null
        val path = (uri.path ?: "").lowercase()
        if (skipExt.any { path.endsWith(it) }) return null

        return try {
            fetch(uri.toString(), headers)
        } catch (e: Exception) {
            null // 交回 WebView 默认处理
        }
    }

    private fun fetch(start: String, reqHeaders: Map<String, String>): WebResourceResponse {
        var current = URL(start)
        var conn: HttpURLConnection
        var redirects = 0
        while (true) {
            conn = (current.openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 10_000
                readTimeout = 30_000
                for ((k, v) in reqHeaders) {
                    // 去掉会暴露「本站页面」的头：不少源站按 Origin/Referer 拦截
                    if (k.equals("Origin", true) || k.equals("Referer", true)) continue
                    if (k.equals("Accept-Encoding", true)) continue
                    setRequestProperty(k, v)
                }
                setRequestProperty("Accept-Encoding", "identity")
            }
            val code = conn.responseCode
            if (code in 300..399 && redirects < 6) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) break
                current = URL(current, loc)
                redirects++
                continue
            }
            break
        }

        val code = conn.responseCode
        val contentType = conn.contentType ?: "application/octet-stream"
        val mime = contentType.substringBefore(';').trim().ifEmpty { "application/octet-stream" }
        val charset = Regex("charset=([^;]+)", RegexOption.IGNORE_CASE)
            .find(contentType)?.groupValues?.get(1)?.trim()?.trim('"')

        val out = linkedMapOf(
            "Access-Control-Allow-Origin" to "*",
            "Access-Control-Expose-Headers" to "*",
            "Cache-Control" to (conn.getHeaderField("Cache-Control") ?: "no-cache"),
        )
        conn.getHeaderField("Content-Range")?.let { out["Content-Range"] = it }
        conn.getHeaderField("Accept-Ranges")?.let { out["Accept-Ranges"] = it }

        val raw: InputStream = if (code >= 400) {
            conn.errorStream ?: ByteArrayInputStream(ByteArray(0))
        } else {
            conn.inputStream
        }
        val stream = BufferedInputStream(raw, 64 * 1024)

        // m3u8 判断：看类型/扩展名，类型含糊时再嗅探文件头
        var isM3u8 = mime.contains("mpegurl", true) || current.path.lowercase().endsWith(".m3u8")
        if (!isM3u8 && code < 400 && (mime.startsWith("text/") || mime == "application/octet-stream" || mime == "binary/octet-stream")) {
            stream.mark(16)
            val head = ByteArray(7)
            val n = stream.read(head)
            stream.reset()
            isM3u8 = n == 7 && String(head, Charsets.US_ASCII) == "#EXTM3U"
        }

        val reason = conn.responseMessage?.takeIf { it.isNotBlank() } ?: if (code < 400) "OK" else "Error"

        if (isM3u8 && code < 400) {
            val cs = try {
                Charset.forName(charset ?: "UTF-8")
            } catch (e: Exception) {
                Charsets.UTF_8
            }
            val text = stream.bufferedReader(cs).use { it.readText() }
            conn.disconnect()
            // 重定向后相对地址要以最终地址为基准：统一改写成绝对地址
            val body = rewriteM3u8(text, current).toByteArray(Charsets.UTF_8)
            return WebResourceResponse("application/vnd.apple.mpegurl", "utf-8", code, reason, out, ByteArrayInputStream(body))
        }

        val len = conn.contentLengthLong
        if (len >= 0) out["Content-Length"] = len.toString()
        return WebResourceResponse(mime, charset, code, reason, out, stream)
    }

    private val uriAttr = Regex("URI=\"([^\"]+)\"")

    private fun rewriteM3u8(text: String, base: URL): String {
        return text.lineSequence().joinToString("\n") { line ->
            val t = line.trim()
            when {
                t.isEmpty() -> line
                t.startsWith("#") -> uriAttr.replace(line) { m -> "URI=\"${absolute(m.groupValues[1], base)}\"" }
                else -> absolute(t, base)
            }
        }
    }

    private fun absolute(ref: String, base: URL): String {
        if (ref.startsWith("http://", true) || ref.startsWith("https://", true) || ref.startsWith("data:", true)) return ref
        return try {
            URL(base, ref).toString()
        } catch (e: Exception) {
            ref
        }
    }
}
