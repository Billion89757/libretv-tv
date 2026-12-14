package com.libretv.box

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.UiModeManager
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/**
 * LibreTV 电视外壳：全屏 WebView 打开部署在 VPS 上的 LibreTV。
 *
 * - 首次启动（或按遥控器「菜单」键）可设置服务器地址；
 * - 返回键先交给网页处理（退全屏 / 关弹窗 / 后退），网页不处理时连按两次退出；
 * - 跨域的视频请求由 MediaInterceptor 在本机直连，视频流量不经过 VPS。
 */
class MainActivity : Activity() {

    private lateinit var root: FrameLayout
    private var webView: WebView? = null
    private var customView: View? = null
    private var customCallback: WebChromeClient.CustomViewCallback? = null
    private var chromeClient: WebChromeClient? = null
    private var lastBackAt = 0L
    private var showingSetup = false

    private val prefs by lazy { getSharedPreferences("libretv", MODE_PRIVATE) }
    private val interceptor = MediaInterceptor { serverUrl()?.let { Uri.parse(it).host } }
    private val updater by lazy { Updater(this) { serverUrl() } }

    /** 电视还是手机：菜单里可手动指定，默认自动识别 */
    private val isTv: Boolean by lazy {
        when (prefs.getString(KEY_UI_MODE, "auto")) {
            "tv" -> true
            "phone" -> false
            else -> detectTv()
        }
    }

    private fun detectTv(): Boolean {
        val ui = getSystemService(UI_MODE_SERVICE) as? UiModeManager
        if (ui?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION) return true
        val pm = packageManager
        if (pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK)) return true
        // 没有触摸屏的设备（电视盒子、部分国产电视）按电视处理
        return !pm.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (isTv) {
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
            // 手机：跟随系统旋转，显示状态栏
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
        }
        root = FrameLayout(this).apply { setBackgroundColor(BG) }
        setContentView(root)
        // Android 15 起应用默认铺满全屏（edge-to-edge）：按系统栏 / 刘海 / 输入法留出边距，
        // 否则网页顶部被状态栏挡住、底部被导航栏挡住。全屏播放隐藏系统栏时边距自动归零。
        if (Build.VERSION.SDK_INT >= 35) {
            root.setOnApplyWindowInsetsListener { v, insets ->
                val i = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()
                )
                v.setPadding(i.left, i.top, i.right, i.bottom)
                insets
            }
        }
        val url = serverUrl()
        if (url == null) showSetup(null) else showWeb(url)
        // 检查更新在 onResume 里做（每 3 小时最多一次）
    }

    private fun serverUrl(): String? {
        val saved = prefs.getString(KEY_SERVER, null)
        if (!saved.isNullOrBlank()) return saved
        return BuildConfig.DEFAULT_SERVER_URL.takeIf { it.isNotBlank() }
    }

    // —— 网页 ——

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun showWeb(url: String) {
        showingSetup = false
        webView?.let {
            root.removeView(it)
            it.destroy()
        }
        root.removeAllViews()

        val wv = WebView(this)
        wv.setBackgroundColor(BG)
        wv.isFocusable = true
        wv.isFocusableInTouchMode = true
        with(wv.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            @Suppress("DEPRECATION")
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            loadWithOverviewMode = true
            useWideViewPort = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            // 网页据此切换电视模式（遥控器导航）；手机 App 用另一个标记，保持触屏界面
            val tag = if (isTv) "LibreTVBox" else "LibreTVApp"
            userAgentString = "$userAgentString $tag/${BuildConfig.VERSION_NAME}"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true)
        wv.addJavascriptInterface(Bridge(), "LibreTVBox")

        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                interceptor.intercept(request)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = false

            override fun onPageFinished(view: WebView, url: String?) {
                CookieManager.getInstance().flush()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    showError(url, error.description?.toString() ?: "未知错误")
                }
            }
        }

        val chrome = object : WebChromeClient() {
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (customView != null) {
                    callback.onCustomViewHidden()
                    return
                }
                customView = view
                customCallback = callback
                root.addView(view, FrameLayout.LayoutParams(MATCH, MATCH))
                webView?.visibility = View.GONE
                if (!isTv) {
                    // 手机全屏播放：转横屏并隐藏系统栏
                    requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    @Suppress("DEPRECATION")
                    window.decorView.systemUiVisibility = (View.SYSTEM_UI_FLAG_FULLSCREEN
                        or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        or View.SYSTEM_UI_FLAG_LAYOUT_STABLE)
                }
            }

            override fun onHideCustomView() {
                customView?.let { root.removeView(it) }
                customView = null
                webView?.visibility = View.VISIBLE
                customCallback?.onCustomViewHidden()
                customCallback = null
                webView?.requestFocus()
                if (!isTv) {
                    requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                    @Suppress("DEPRECATION")
                    window.decorView.systemUiVisibility = 0
                }
            }

            // 去掉 WebView 视频加载前默认的灰色播放图标
            override fun getDefaultVideoPoster(): Bitmap = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
        }
        chromeClient = chrome
        wv.webChromeClient = chrome

        webView = wv
        root.addView(wv, FrameLayout.LayoutParams(MATCH, MATCH))
        wv.requestFocus()
        wv.loadUrl(url)
    }

    private fun showError(url: String, reason: String) {
        val panel = panel()
        panel.addView(title("连接不上服务器"))
        panel.addView(text("$url\n$reason", 18f, Color.parseColor("#94A3B8")))
        val retry = button("重新连接") { showWeb(url) }
        panel.addView(retry)
        panel.addView(button("修改服务器地址") { showSetup(null) })
        overlay(panel)
        retry.requestFocus()
    }

    // —— 设置服务器地址 ——

    private fun showSetup(error: String?) {
        showingSetup = true
        val panel = panel()
        panel.addView(title("LibreTV 电视版"))
        panel.addView(text("输入服务器地址，例如 http://1.2.3.4:8080", 18f, Color.parseColor("#94A3B8")))

        val input = EditText(this).apply {
            setText(serverUrl() ?: "http://")
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_DONE
            setTextColor(Color.WHITE)
            setHintTextColor(Color.GRAY)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            background = rounded(Color.parseColor("#1E293B"), Color.parseColor("#3B82F6"))
            setSelection(text.length)
        }
        panel.addView(input, LinearLayout.LayoutParams(minOf(dp(560), resources.displayMetrics.widthPixels - dp(96)), ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(20)
        })

        val errView = text(error ?: "", 16f, Color.parseColor("#F87171"))
        panel.addView(errView)

        val save = button("保存并打开") {
            val normalized = normalize(input.text.toString())
            if (normalized == null) {
                errView.text = "地址格式不对，请以 http:// 或 https:// 开头"
                input.requestFocus()
            } else {
                hideKeyboard(input)
                prefs.edit().putString(KEY_SERVER, normalized).apply()
                showWeb(normalized)
            }
        }
        input.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) {
                save.performClick()
                true
            } else {
                false
            }
        }
        panel.addView(save)
        if (serverUrl() != null) {
            panel.addView(button("取消") { serverUrl()?.let { showWeb(it) } })
        }
        overlay(panel, replace = true)
        input.requestFocus()
    }

    private fun normalize(raw: String): String? {
        var s = raw.trim()
        if (s.isEmpty() || s == "http://" || s == "https://") return null
        if (!s.startsWith("http://", true) && !s.startsWith("https://", true)) s = "http://$s"
        s = s.trimEnd('/')
        val uri = Uri.parse(s)
        if (uri.host.isNullOrBlank()) return null
        return s
    }

    // —— 遥控器按键 ——

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        when (event.keyCode) {
            KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_ESCAPE -> {
                if (event.action == KeyEvent.ACTION_UP) handleBack()
                return true
            }
            KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_SETTINGS -> {
                if (event.action == KeyEvent.ACTION_UP) showMenu()
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    private fun handleBack() {
        if (customView != null) {
            chromeClient?.onHideCustomView()
            return
        }
        if (showingSetup) {
            val url = serverUrl()
            if (url != null) showWeb(url) else confirmExit()
            return
        }
        val wv = webView ?: return confirmExit()
        if (root.childCount > 1) {
            // 错误提示面板
            root.removeViewAt(root.childCount - 1)
            wv.requestFocus()
            return
        }
        wv.evaluateJavascript(
            "(function(){try{return window.__ltvTvBack?!!window.__ltvTvBack():false}catch(e){return false}})()"
        ) { result ->
            if (result == "true") return@evaluateJavascript
            if (wv.canGoBack()) wv.goBack() else confirmExit()
        }
    }

    private fun confirmExit() {
        val now = System.currentTimeMillis()
        if (now - lastBackAt < 2000) {
            finish()
        } else {
            lastBackAt = now
            Toast.makeText(this, "再按一次返回键退出", Toast.LENGTH_SHORT).show()
        }
    }

    private fun showMenu() {
        val modeLabel = when (prefs.getString(KEY_UI_MODE, "auto")) {
            "tv" -> "电视"
            "phone" -> "手机"
            else -> "自动（当前识别为${if (detectTv()) "电视" else "手机"}）"
        }
        val items = arrayOf(
            "打开设置（视频源）", "我的收藏", "观看历史", "刷新页面", "修改服务器地址", "清除网页缓存", "退出",
            "检查更新", "界面模式：$modeLabel",
        )
        AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("LibreTV ${BuildConfig.VERSION_NAME}")
            .setItems(items) { _, which ->
                when (which) {
                    0 -> clickPageButton("设置")
                    1 -> clickPageButton("我的收藏")
                    2 -> clickPageButton("观看历史")
                    3 -> webView?.reload() ?: serverUrl()?.let { showWeb(it) }
                    4 -> showSetup(null)
                    5 -> {
                        webView?.clearCache(true)
                        Toast.makeText(this, "缓存已清除", Toast.LENGTH_SHORT).show()
                        webView?.reload()
                    }
                    6 -> finish()
                    7 -> updater.check(manual = true)
                    8 -> chooseUiMode()
                }
            }
            .show()
    }

    private fun chooseUiMode() {
        val values = arrayOf("auto", "tv", "phone")
        val labels = arrayOf("自动识别", "电视（遥控器操作）", "手机（触屏操作）")
        val current = values.indexOf(prefs.getString(KEY_UI_MODE, "auto")).coerceAtLeast(0)
        AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("界面模式")
            .setSingleChoiceItems(labels, current) { dialog, which ->
                dialog.dismiss()
                if (values[which] != prefs.getString(KEY_UI_MODE, "auto")) {
                    prefs.edit().putString(KEY_UI_MODE, values[which]).apply()
                    Toast.makeText(this, "已切换，正在重新打开", Toast.LENGTH_SHORT).show()
                    recreate()
                }
            }
            .show()
    }

    /** 点击网页顶栏上对应的按钮（只有首页等带顶栏的页面才有） */
    private fun clickPageButton(label: String) {
        val wv = webView ?: return
        val js = "(function(){var b=Array.prototype.slice.call(document.querySelectorAll('button[aria-label=\"$label\"]'))" +
            ".filter(function(x){return x.offsetParent!==null})[0];if(!b)return false;b.click();return true})()"
        wv.requestFocus()
        wv.evaluateJavascript(js) { result ->
            if (result != "true") {
                Toast.makeText(this, "请先回到首页再打开「$label」", Toast.LENGTH_SHORT).show()
            }
        }
    }

    // —— 网页可调用的原生方法（window.LibreTVBox.xxx） ——

    inner class Bridge {
        @JavascriptInterface
        fun openSettings() = runOnUiThread { showSetup(null) }

        @JavascriptInterface
        fun exitApp() = runOnUiThread { finish() }

        @JavascriptInterface
        fun version(): String = BuildConfig.VERSION_NAME

        /** 手机上没有菜单键：网页里的「App 设置」调用它 */
        @JavascriptInterface
        fun openMenu() = runOnUiThread { showMenu() }

        @JavascriptInterface
        fun checkUpdate() = runOnUiThread { updater.check(manual = true) }
    }

    // —— 生命周期 ——

    override fun onResume() {
        super.onResume()
        webView?.onResume()
        updater.onResume()
        if (::root.isInitialized) updater.check()
    }

    override fun onPause() {
        webView?.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onDestroy() {
        webView?.destroy()
        webView = null
        super.onDestroy()
    }

    // —— 简单的原生界面组件（不依赖任何库） ——

    private fun panel(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        setBackgroundColor(BG)
        setPadding(dp(48), dp(48), dp(48), dp(48))
    }

    private fun overlay(panel: View, replace: Boolean = false) {
        if (replace) {
            webView?.let {
                root.removeView(it)
                it.destroy()
            }
            webView = null
            root.removeAllViews()
        }
        root.addView(panel, FrameLayout.LayoutParams(MATCH, MATCH))
    }

    private fun title(s: String) = text(s, 30f, Color.WHITE).apply {
        paint.isFakeBoldText = true
    }

    private fun text(s: String, sp: Float, color: Int) = TextView(this).apply {
        text = s
        setTextColor(color)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
        gravity = Gravity.CENTER
        setPadding(0, dp(8), 0, dp(8))
    }

    private fun button(label: String, onClick: () -> Unit): Button = Button(this).apply {
        text = label
        isAllCaps = false
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
        setTextColor(Color.WHITE)
        isFocusable = true
        background = rounded(Color.parseColor("#1E293B"), Color.TRANSPARENT)
        setOnFocusChangeListener { v, has ->
            v.background = if (has) rounded(Color.parseColor("#2563EB"), Color.parseColor("#93C5FD"))
            else rounded(Color.parseColor("#1E293B"), Color.TRANSPARENT)
        }
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(minOf(dp(360), resources.displayMetrics.widthPixels - dp(96)), ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(16)
        }
    }

    private fun rounded(fill: Int, stroke: Int) = GradientDrawable().apply {
        cornerRadius = dp(10).toFloat()
        setColor(fill)
        if (stroke != Color.TRANSPARENT) setStroke(dp(3), stroke)
    }

    private fun hideKeyboard(v: View) {
        (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(v.windowToken, 0)
    }

    private fun dp(v: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics
    ).toInt()

    companion object {
        private const val KEY_SERVER = "server_url"
        private const val KEY_UI_MODE = "ui_mode"
        private const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
        private val BG = Color.parseColor("#0B101A")
    }
}
