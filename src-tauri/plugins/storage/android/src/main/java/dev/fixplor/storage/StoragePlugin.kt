package dev.fixplor.storage

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.webkit.MimeTypeMap
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

@InvokeArg
class OpenFileArgs {
  lateinit var path: String
}

@InvokeArg
class SecretArgs {
  lateinit var id: String
  var value: String? = null
}

/**
 * 全ファイルへのアクセス（check・request）と、資格情報の箱（secretGet・secretSet・secretDelete）。
 * 資格情報は、Rust（OsStore）からだけ呼ぶ。WebView の JS へは権限を出さない（default.toml に入れない）。
 *
 * 全ファイルへのアクセス: Android 11 以上は「すべてのファイルへのアクセス」の許可（設定画面で与える）。
 * Android 10 以下は、保存領域（読み書き）の許可。最初の 1 回はシステムのダイアログ、拒否したあとは設定画面で与える。
 */
@TauriPlugin
class StoragePlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    private const val KEY_ALIAS = "fixplor-secrets"
    private const val SECRET_DIR = "secrets"
    private const val PREFS = "fixplor-storage"
    private const val ASKED_KEY = "legacy-permission-asked"
    private const val REQUEST_CODE = 4021
  }

  private val legacyPermissions = arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE, android.Manifest.permission.WRITE_EXTERNAL_STORAGE)

  private fun granted(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      legacyPermissions.all { ContextCompat.checkSelfPermission(activity, it) == PackageManager.PERMISSION_GRANTED }
    }

  @Command
  fun check(invoke: Invoke) {
    val ret = JSObject()
    ret.put("granted", granted())
    invoke.resolve(ret)
  }

  /** 最初の 1 回だけ、システムの許可ダイアログを出せる（拒否のあとは、設定画面で与える） */
  private fun asked(): Boolean = activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE).getBoolean(ASKED_KEY, false)

  @Command
  fun request(invoke: Invoke) {
    try {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R && !asked()) {
        // Android 10 以下: 保存領域の許可のダイアログ（結果は、戻ったあとに check で確かめる）
        activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE).edit().putBoolean(ASKED_KEY, true).apply()
        ActivityCompat.requestPermissions(activity, legacyPermissions, REQUEST_CODE)
        invoke.resolve()
        return
      }
      // Android 11 以上: このアプリの「すべてのファイルへのアクセス」の画面
      // Android 10 以下（拒否したあと）: アプリの情報
      val pkg = Uri.parse("package:${activity.packageName}")
      val action = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION else Settings.ACTION_APPLICATION_DETAILS_SETTINGS
      activity.startActivity(Intent(action, pkg))
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("設定画面を開けませんでした: ${e.message}")
    }
  }

  /**
   * ファイルを、ほかのアプリで開く（FileProvider の content:// で渡す）。種類は拡張子から決める。
   * APK は、インストーラーを選ぶ画面を出す。Rust（fs_open）からだけ呼ぶ
   */
  @Command
  fun openFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(OpenFileArgs::class.java)
      val file = File(args.path)
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
      val ext = file.extension.lowercase()
      val apk = ext == "apk"
      val mime = if (apk) "application/vnd.android.package-archive" else MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
      val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      activity.startActivity(if (apk) Intent.createChooser(view, null) else view)
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("開けませんでした: ${e.message}")
    }
  }

  /** Android Keystore の鍵（無ければ作る）。鍵はデバイスの外へ出ない（エクスポートできない） */
  private fun boxKey(): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(
      KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build(),
    )
    return gen.generateKey()
  }

  private fun secretDir(): File = File(activity.filesDir, SECRET_DIR).apply { mkdirs() }

  private fun secretFile(id: String): File = File(secretDir(), SecretBox.fileName(id))

  @Command
  fun secretGet(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SecretArgs::class.java)
      val file = secretFile(args.id)
      val ret = JSObject()
      if (!file.exists()) {
        ret.put("found", false)
      } else {
        ret.put("found", true)
        ret.put("value", SecretBox(boxKey()).open(args.id, file.readBytes()))
      }
      invoke.resolve(ret)
    } catch (e: Exception) {
      invoke.reject("資格情報を読めません")
    }
  }

  @Command
  fun secretSet(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SecretArgs::class.java)
      val value = args.value ?: throw IllegalArgumentException("値がありません")
      val blob = SecretBox(boxKey()).seal(args.id, value)
      // 書きかけを残さない: 一時の名前へ書いてから付け替える
      val file = secretFile(args.id)
      val tmp = File(file.parentFile, file.name + ".tmp")
      tmp.writeBytes(blob)
      if (!tmp.renameTo(file)) {
        tmp.delete()
        throw IllegalStateException("保存できません")
      }
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("資格情報を保存できません")
    }
  }

  @Command
  fun secretDelete(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SecretArgs::class.java)
      secretFile(args.id).delete()
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("資格情報を消せません")
    }
  }
}
