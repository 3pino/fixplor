package dev.fixplor.app

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onNewIntent(intent: Intent) {
    // 後から読むプラグインのために残す: プロセスが終了した後に権限の通知を押すと、プラグインを読み込む前にここへ届く
    setIntent(intent)
    super.onNewIntent(intent)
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
