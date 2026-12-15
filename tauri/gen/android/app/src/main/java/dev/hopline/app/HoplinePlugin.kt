// The Android parts of PLATFORM.md that need Android APIs. Only Hopline's Rust shell
// (src/android.rs) calls these commands; the page has no permission to reach the plugin.
package dev.hopline.app

import android.Manifest
import android.app.Activity
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.system.Os
import android.util.Base64
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import java.io.File
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")])
class HoplinePlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null
  private var back: OnBackPressedCallback? = null
  private val keystoreLock = Any()

  override fun load(webView: WebView) {
    this.webView = webView
    // Back goes to the page first (close the keyboard, dialogs and views, then Connections);
    // the page calls `leave` when there is nothing left to close.
    val callback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        webView.evaluateJavascript("window.hoplineBack ? (window.hoplineBack(), 1) : 0") { handled ->
          if (handled != "1") goBack()
        }
      }
    }
    back = callback
    (activity as ComponentActivity).onBackPressedDispatcher.addCallback(callback)
  }

  private fun goBack() {
    // Move the task to the background instead of finishing MainActivity so running SSH sessions
    // and tunnels stay alive (even on Android 8-11 where Back otherwise finishes the root activity).
    if (!activity.moveTaskToBack(true)) {
      val callback = back
      callback?.isEnabled = false
      (activity as ComponentActivity).onBackPressedDispatcher.onBackPressed()
      callback?.isEnabled = true
    }
  }

  private fun background(invoke: Invoke, work: () -> JSObject) {
    Thread {
      try {
        invoke.resolve(work())
      } catch (error: Exception) {
        invoke.reject(error.message ?: "Hopline could not finish the operation.")
      }
    }.start()
  }

  @Command
  fun paths(invoke: Invoke) {
    val files = activity.filesDir
    // Keep device files and local-shell HOME inside app-private internal storage, never on shared
    // external storage and never pointing at filesDir itself (which also holds tauri/vault/).
    val deviceFiles = File(files, "device-files").apply { mkdirs() }
    invoke.resolve(JSObject().put("files", files.absolutePath).put("external", deviceFiles.absolutePath))
  }

  // Android Keystore: the same alias and format as the 1.45 app, so the
  // non-exportable AES key `hopline.device-key.v1` wraps the device key as IV(12) || GCM.

  private fun generateKey(strongBox: Boolean): SecretKey {
    val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setKeySize(256)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
    if (strongBox && Build.VERSION.SDK_INT >= 28) spec.setIsStrongBoxBacked(true)
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(spec.build())
    return generator.generateKey()
  }

  private fun keyInfo(key: SecretKey): KeyInfo {
    val factory = SecretKeyFactory.getInstance(key.algorithm, "AndroidKeyStore")
    return factory.getKeySpec(key, KeyInfo::class.java) as KeyInfo
  }

  /** The wrapping key, or null. Only `create` makes one; unwrapping never does. */
  private fun deviceWrappingKey(create: Boolean): SecretKey? = synchronized(keystoreLock) {
    val store = KeyStore.getInstance("AndroidKeyStore")
    store.load(null)
    var key = store.getKey(ALIAS, null) as SecretKey?
    if (key == null) {
      if (!create) return@synchronized null
      key = try {
        generateKey(true)
      } catch (error: GeneralSecurityException) {
        generateKey(false)
      } catch (error: ProviderException) {
        generateKey(false)
      } catch (error: NoSuchMethodError) {
        generateKey(false)
      }
    }
    if (key!!.encoded != null || !(keyInfo(key).isInsideSecureHardware || softwareKeystoreAllowed())) return@synchronized null
    return@synchronized key
  }

  /** Emulators only have a software Keystore. The emulator test build accepts it there, so the
   *  test can exercise wrapping, unwrapping and rotation; the APK people install never does. */
  private fun softwareKeystoreAllowed(): Boolean =
    BuildConfig.E2E && (Build.HARDWARE == "ranchu" || Build.HARDWARE == "goldfish")

  @Command
  fun secureAvailable(invoke: Invoke) {
    background(invoke) {
      val available = try { deviceWrappingKey(true) != null } catch (error: Exception) { false }
      JSObject().put("value", available)
    }
  }

  @Command
  fun secureCrypt(invoke: Invoke) {
    val args = invoke.getArgs()
    val value = args.getString("value", "") ?: ""
    val wrap = args.getBoolean("wrap", false)
    background(invoke) {
      val failure = "Android Keystore could not protect or authenticate the device key."
      val data = try { Base64.decode(value, Base64.NO_WRAP) } catch (error: IllegalArgumentException) { null }
      if (data == null || data.size != (if (wrap) 32 else 60)) throw Exception("Invalid Android Keystore payload.")
      val key = deviceWrappingKey(wrap) ?: throw Exception(failure)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      val result = try {
        if (wrap) {
          cipher.init(Cipher.ENCRYPT_MODE, key)
          cipher.iv + cipher.doFinal(data)
        } else {
          cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, data.copyOf(12)))
          cipher.doFinal(data, 12, 48)
        }
      } catch (error: GeneralSecurityException) {
        throw Exception(failure)
      }
      JSObject().put("value", Base64.encodeToString(result, Base64.NO_WRAP))
    }
  }

  /** Facts for the emulator test; the key itself cannot leave the Keystore. */
  @Command
  fun keystoreInfo(invoke: Invoke) {
    background(invoke) {
      val store = KeyStore.getInstance("AndroidKeyStore")
      store.load(null)
      val key = store.getKey(ALIAS, null) as SecretKey?
      val result = JSObject().put("present", key != null)
      if (key != null) {
        val info = keyInfo(key)
        result.put("encodedIsNull", key.encoded == null)
        result.put("insideSecureHardware", info.isInsideSecureHardware)
        result.put("keySize", info.keySize)
        result.put("algorithm", key.algorithm)
        if (Build.VERSION.SDK_INT >= 31) result.put("securityLevel", info.securityLevel)
        result.put("exportFailed", try {
          SecretKeyFactory.getInstance(key.algorithm, "AndroidKeyStore")
            .getKeySpec(key, javax.crypto.spec.SecretKeySpec::class.java)
          false
        } catch (error: Exception) {
          true
        })
      }
      result
    }
  }

  // Storage Access Framework: backups, SCP upload and download, "Save device file as".

  @Command
  fun chooseDocument(invoke: Invoke) {
    val args = invoke.getArgs()
    val saving = args.getBoolean("saving", false)
    val name = args.getString("name", "") ?: ""
    val intent = Intent(if (saving) Intent.ACTION_CREATE_DOCUMENT else Intent.ACTION_OPEN_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType(if (saving) "application/octet-stream" else "*/*")
    if (saving) intent.putExtra(Intent.EXTRA_TITLE, name.ifEmpty { "hopline-file" })
    if (Build.VERSION.SDK_INT >= 26) {
      val downloads = Uri.parse("content://com.android.externalstorage.documents/document/primary%3A" + Environment.DIRECTORY_DOWNLOADS)
      intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, downloads)
    }
    activity.runOnUiThread {
      try {
        startActivityForResult(invoke, intent, "documentChosen")
      } catch (error: Exception) {
        invoke.reject("No file picker is available on this device.")
      }
    }
  }

  private fun isSafeExternalDocumentUri(uri: Uri): Boolean {
    if (uri.scheme != ContentResolver.SCHEME_CONTENT) return false
    val rawAuthority = uri.authority?.lowercase() ?: return false
    val authority = rawAuthority.substringAfterLast('@')
    if (authority.isEmpty()) return false
    val pkg = activity.packageName.lowercase()
    if (authority == pkg || authority.startsWith("$pkg.")) return false
    return true
  }

  @ActivityCallback
  fun documentChosen(invoke: Invoke, result: ActivityResult) {
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null) {
      invoke.resolve(JSObject().put("uri", null as String?).put("name", null as String?))
      return
    }
    if (!isSafeExternalDocumentUri(uri)) {
      invoke.reject("Choose a file through an external document provider.")
      return
    }
    var name: String? = null
    try {
      activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) name = cursor.getString(0)
      }
    } catch (error: Exception) {
    }
    invoke.resolve(JSObject().put("uri", uri.toString()).put("name", name))
  }

  @Command
  fun openDocument(invoke: Invoke) {
    val args = invoke.getArgs()
    val uri = Uri.parse(args.getString("uri", "") ?: "")
    val write = args.getBoolean("write", false)
    background(invoke) {
      if (!isSafeExternalDocumentUri(uri)) {
        throw Exception("Choose a file through an external document provider.")
      }
      val resolver = activity.contentResolver
      var fellBackToW = false
      val descriptor = if (write) {
        // "wt" replaces the contents; a few providers only know "w".
        try {
          resolver.openFileDescriptor(uri, "wt")
        } catch (error: Exception) {
          fellBackToW = true
          resolver.openFileDescriptor(uri, "w")
        }
      } else {
        resolver.openFileDescriptor(uri, "r")
      } ?: throw Exception("Hopline could not open the file.")
      try {
        val stat = Os.fstat(descriptor.fileDescriptor)
        if (stat.st_uid == Os.getuid()) {
          throw Exception("Refused to open an internal Hopline file through the document picker.")
        }
        val dataDir = File(activity.applicationInfo.dataDir).canonicalPath
        val resolved = try { Os.readlink("/proc/self/fd/${descriptor.fd}") } catch (_: Exception) { null }
        val pkgData = "/data/data/${activity.packageName}"
        if (resolved != null && (
          resolved == dataDir || resolved.startsWith("$dataDir/") ||
          resolved == pkgData || resolved.startsWith("$pkgData/")
        )) {
          throw Exception("Refused to open an internal Hopline file through the document picker.")
        }
        if (write && fellBackToW) {
          try { Os.ftruncate(descriptor.fileDescriptor, 0) } catch (_: Exception) {}
        }
      } catch (error: Exception) {
        descriptor.close()
        throw error
      }
      JSObject().put("fd", descriptor.detachFd())
    }
  }

  @Command
  fun leave(invoke: Invoke) {
    activity.runOnUiThread {
      goBack()
      invoke.resolve()
    }
  }

  @Command
  fun showKeyboard(invoke: Invoke) {
    activity.runOnUiThread {
      val view = webView
      val manager = activity.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager?
      if (view != null && manager != null) {
        val shown = Build.VERSION.SDK_INT >= 30 &&
          view.rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == true
        if (!shown) {
          view.requestFocus()
          manager.showSoftInput(view, 0)
        }
      }
      invoke.resolve()
    }
  }

  /** The SSH core's counts of open tunnels and sessions (background service). */
  @Command
  fun backgroundUpdate(invoke: Invoke) {
    val args = invoke.getArgs()
    HoplineService.update(activity.applicationContext, args.getInteger("tunnels", 0), args.getInteger("sessions", 0))
    invoke.resolve()
  }

  private fun notificationsGranted(): Boolean =
    Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED

  /** Asks for the notification permission (Android 13+), once Android allows asking. */
  @Command
  fun notificationPermission(invoke: Invoke) {
    if (notificationsGranted()) {
      invoke.resolve(JSObject().put("granted", true))
    } else {
      requestPermissionForAlias("notifications", invoke, "notificationPermissionAnswered")
    }
  }

  @PermissionCallback
  fun notificationPermissionAnswered(invoke: Invoke) {
    invoke.resolve(JSObject().put("granted", notificationsGranted()))
  }

  /** Opens a validated HTTPS release URL in the system browser. */
  @Command
  fun openUrl(invoke: Invoke) {
    val url = invoke.getArgs().getString("url", "") ?: ""
    if (!RELEASE_URL.matches(url)) {
      invoke.reject("Unsupported URL.")
      return
    }
    activity.runOnUiThread {
      try {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
        activity.startActivity(intent)
        invoke.resolve()
      } catch (error: Exception) {
        invoke.reject("Hopline could not open the browser.")
      }
    }
  }

  companion object {
    const val ALIAS = "hopline.device-key.v1"
    private val RELEASE_URL = Regex("^https://github\\.com/SuperOlle/hopline/releases(?:/(?:latest|tag/[A-Za-z0-9._+-]{1,128}))?$")
  }
}
