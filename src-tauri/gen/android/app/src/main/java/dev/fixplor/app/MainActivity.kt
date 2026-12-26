package dev.fixplor.app

import android.os.Build
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    // 動画の全画面（FullscreenVideoClient.kt）。wry は、この呼び出しのあとで WebChromeClient を付けるので、次の回で包む。
    // 付いているものを読めない Android 7 は、全画面なし
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      webView.post { webView.webChromeClient?.let { webView.webChromeClient = FullscreenVideoClient(this, it) } }
    }
  }
}
