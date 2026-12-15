package dev.hopline.app

import android.os.Bundle
import android.webkit.WebView

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // No remote WebView debugging (chrome://inspect) in the APK people install; only the
    // emulator test build turns it on, to read the page's console.
    WebView.setWebContentsDebuggingEnabled(BuildConfig.E2E)
    super.onCreate(savedInstanceState)
  }
}
