package dev.fixplor.app

import android.content.Intent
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
    // Full screen for videos (FullscreenVideoClient.kt). wry sets its WebChromeClient after this call, so wrap it in
    // the next turn
    webView.post { webView.webChromeClient?.let { webView.webChromeClient = FullscreenVideoClient(this, it) } }
  }
}
