package com.libretv.box

import android.app.Activity
import android.app.AlertDialog
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * 应用内更新：从自己的服务器（VPS）取 /app/version.json，有新版本就下载 /app/LibreTV.apk 安装。
 *
 * 安装走系统 PackageInstaller：
 * - 首次由本 App 安装更新时，系统会弹一次确认（以及首次的「允许安装未知应用」授权）；
 * - Android 12 及以上，之后由本 App 安装的更新可以免确认直接装好。
 * 安装完成后 App 会被系统关闭，需要重新打开。
 */
class Updater(private val activity: Activity, private val serverUrl: () -> String?) {

    private val prefs = activity.getSharedPreferences("libretv", Context.MODE_PRIVATE)
    @Volatile private var busy = false
    private var pendingAfterPermission: Remote? = null

    data class Remote(val code: Int, val name: String, val url: String, val notes: String)

    /** 启动时 / 回到前台时调用；manual=true 时没有更新也会提示 */
    fun check(manual: Boolean = false) {
        val base = serverUrl() ?: return
        if (busy) return
        if (!manual) {
            val last = prefs.getLong(KEY_LAST_CHECK, 0)
            if (System.currentTimeMillis() - last < CHECK_INTERVAL_MS) return
        }
        prefs.edit().putLong(KEY_LAST_CHECK, System.currentTimeMillis()).apply()
        Thread {
            val remote = try {
                fetchVersion(base)
            } catch (e: Exception) {
                null
            }
            activity.runOnUiThread {
                if (activity.isFinishing) return@runOnUiThread
                when {
                    remote == null -> if (manual) toast("检查更新失败，请稍后再试")
                    remote.code <= BuildConfig.VERSION_CODE -> if (manual) toast("已是最新版本 ${BuildConfig.VERSION_NAME}")
                    else -> offer(remote)
                }
            }
        }.start()
    }

    /** 从「允许安装未知应用」设置页回来后继续 */
    fun onResume() {
        val r = pendingAfterPermission ?: return
        if (canInstall()) {
            pendingAfterPermission = null
            install(r)
        }
    }

    private fun fetchVersion(base: String): Remote {
        val conn = URL("$base/app/version.json?t=${System.currentTimeMillis()}").openConnection() as HttpURLConnection
        conn.connectTimeout = 8_000
        conn.readTimeout = 8_000
        conn.setRequestProperty("Cache-Control", "no-cache")
        try {
            if (conn.responseCode != 200) throw IllegalStateException("HTTP ${conn.responseCode}")
            val json = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            val url = json.optString("url", "/app/LibreTV.apk")
            val abs = if (url.startsWith("http")) url else base.trimEnd('/') + "/" + url.trimStart('/')
            return Remote(json.getInt("versionCode"), json.optString("versionName", ""), abs, json.optString("notes", ""))
        } finally {
            conn.disconnect()
        }
    }

    private fun offer(r: Remote) {
        val msg = buildString {
            append("当前 ${BuildConfig.VERSION_NAME}，最新 ${r.name}")
            if (r.notes.isNotBlank()) append("\n\n").append(r.notes)
            append("\n\n更新完成后 App 会自动关闭，请重新打开。")
        }
        AlertDialog.Builder(activity, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("发现新版本")
            .setMessage(msg)
            .setPositiveButton("立即更新") { _, _ -> install(r) }
            .setNegativeButton("稍后", null)
            .show()
            .getButton(AlertDialog.BUTTON_POSITIVE)?.requestFocus()
    }

    private fun canInstall(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || activity.packageManager.canRequestPackageInstalls()

    private fun install(r: Remote) {
        if (!canInstall()) {
            pendingAfterPermission = r
            AlertDialog.Builder(activity, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle("需要授权一次")
                .setMessage("请在接下来的页面里允许 LibreTV「安装未知应用」，然后按返回键回来，更新会自动继续。")
                .setPositiveButton("去设置") { _, _ ->
                    try {
                        activity.startActivity(
                            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
                        )
                    } catch (e: Exception) {
                        // 部分电视没有这个设置页：直接尝试安装，系统会自己提示
                        pendingAfterPermission = null
                        startDownload(r)
                    }
                }
                .setNegativeButton("取消") { _, _ -> pendingAfterPermission = null }
                .show()
            return
        }
        startDownload(r)
    }

    private fun startDownload(r: Remote) {
        if (busy) return
        busy = true
        toast("正在下载新版本…")
        Thread {
            var error: String? = null
            try {
                downloadAndCommit(r)
            } catch (e: Exception) {
                error = e.message ?: e.javaClass.simpleName
            } finally {
                busy = false
            }
            if (error != null) activity.runOnUiThread { toast("更新失败：$error") }
        }.start()
    }

    private fun downloadAndCommit(r: Remote) {
        val installer = activity.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(activity.packageName)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val sessionId = installer.createSession(params)
        val session = installer.openSession(sessionId)
        try {
            val conn = URL(r.url).openConnection() as HttpURLConnection
            conn.connectTimeout = 15_000
            conn.readTimeout = 60_000
            try {
                if (conn.responseCode != 200) throw IllegalStateException("下载失败 HTTP ${conn.responseCode}")
                val total = conn.contentLengthLong
                session.openWrite("base.apk", 0, total).use { out ->
                    conn.inputStream.use { input ->
                        val buf = ByteArray(64 * 1024)
                        var done = 0L
                        var lastPct = -1
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            done += n
                            if (total > 0) {
                                val pct = (done * 100 / total).toInt()
                                if (pct / 25 != lastPct / 25) {
                                    lastPct = pct
                                    if (pct in 1..99) activity.runOnUiThread { toast("下载中 $pct%") }
                                }
                            }
                        }
                    }
                    session.fsync(out)
                }
            } finally {
                conn.disconnect()
            }
            val intent = Intent(activity, InstallReceiver::class.java)
            var flags = PendingIntent.FLAG_UPDATE_CURRENT
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags = flags or PendingIntent.FLAG_MUTABLE
            val pi = PendingIntent.getBroadcast(activity, sessionId, intent, flags)
            activity.runOnUiThread { toast("下载完成，正在安装…") }
            session.commit(pi.intentSender)
        } catch (e: Exception) {
            session.abandon()
            throw e
        } finally {
            session.close()
        }
    }

    private fun toast(s: String) = Toast.makeText(activity, s, Toast.LENGTH_SHORT).show()

    companion object {
        private const val KEY_LAST_CHECK = "update_last_check"
        private const val CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000L
    }
}

/** 接收系统安装结果：需要用户确认时弹出系统安装界面 */
class InstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, Int.MIN_VALUE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm: Intent? = if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                if (confirm != null) {
                    confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    try {
                        context.startActivity(confirm)
                    } catch (e: Exception) {
                        Toast.makeText(context, "无法打开安装界面：${e.message}", Toast.LENGTH_LONG).show()
                    }
                }
            }
            PackageInstaller.STATUS_SUCCESS -> Unit
            else -> {
                val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "未知原因"
                Toast.makeText(context, "更新没有完成：$msg", Toast.LENGTH_LONG).show()
            }
        }
    }
}
