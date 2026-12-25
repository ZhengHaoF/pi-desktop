package dev.pidesktop.pi_remote

import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream

class MainActivity : FlutterActivity() {
    companion object {
        private const val CHANNEL = "dev.pidesktop.pi_remote/files"
        private const val REQ_PICK_FILE = 4201
    }

    private var pendingPickResult: MethodChannel.Result? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL)
            .setMethodCallHandler { call, result -> handleCall(call, result) }
    }

    private fun handleCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "pickFile" -> startPickFile(result)
            "saveToDownloads" -> saveToDownloads(call, result)
            "shareFile" -> launchUriIntent(call, result, Intent.ACTION_SEND)
            "openFile" -> launchUriIntent(call, result, Intent.ACTION_VIEW)
            else -> result.notImplemented()
        }
    }

    private fun startPickFile(result: MethodChannel.Result) {
        if (pendingPickResult != null) {
            result.error("BUSY", "File picker is already open", null)
            return
        }
        pendingPickResult = result
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        @Suppress("DEPRECATION")
        startActivityForResult(intent, REQ_PICK_FILE)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_PICK_FILE) return
        val callback = pendingPickResult ?: return
        pendingPickResult = null
        if (resultCode != Activity.RESULT_OK || data?.data == null) {
            callback.success(null)
            return
        }
        val uri = data.data!!
        Thread {
            try {
                var displayName = "file"
                var size = -1L
                contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (nameIdx >= 0 && !cursor.isNull(nameIdx)) displayName = cursor.getString(nameIdx)
                        if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx)
                    }
                }
                val safeName = sanitizeName(displayName)
                val mime = contentResolver.getType(uri) ?: "application/octet-stream"
                val dest = File(cacheDir, "pi_pick_${System.currentTimeMillis()}_$safeName")
                var copied = 0L
                contentResolver.openInputStream(uri)?.use { input ->
                    FileOutputStream(dest).use { output ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            output.write(buf, 0, n)
                            copied += n
                        }
                    }
                } ?: throw IllegalStateException("Unable to read selected file")
                runOnUiThread {
                    callback.success(
                        mapOf(
                            "path" to dest.absolutePath,
                            "name" to safeName,
                            "size" to if (size > 0) size else copied,
                            "mime" to mime,
                        )
                    )
                }
            } catch (e: Exception) {
                runOnUiThread {
                    callback.error("PICK_FAILED", e.message ?: "Failed to read file", null)
                }
            }
        }.start()
    }

    private fun saveToDownloads(call: MethodCall, result: MethodChannel.Result) {
        val sourcePath = call.argument<String>("sourcePath")
        val rawName = call.argument<String>("fileName") ?: "file"
        val mime = call.argument<String>("mime") ?: "application/octet-stream"
        if (sourcePath.isNullOrBlank()) {
            result.error("INVALID_ARGS", "sourcePath is required", null)
            return
        }
        val source = File(sourcePath)
        if (!source.exists()) {
            result.error("NOT_FOUND", "Temporary file not found", null)
            return
        }
        val safeName = sanitizeName(rawName)
        Thread {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, mime)
                        put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/Pi Go")
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw IllegalStateException("MediaStore insert failed")
                    contentResolver.openOutputStream(uri)?.use { out ->
                        FileInputStream(source).use { input -> input.copyTo(out) }
                    } ?: throw IllegalStateException("MediaStore output stream unavailable")
                    values.clear()
                    values.put(MediaStore.Downloads.IS_PENDING, 0)
                    contentResolver.update(uri, values, null, null)
                    runOnUiThread {
                        result.success(
                            mapOf(
                                "uri" to uri.toString(),
                                "displayPath" to "Download/Pi Go/$safeName",
                            )
                        )
                    }
                } else {
                    @Suppress("DEPRECATION")
                    val base = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "Pi Go")
                    base.mkdirs()
                    val dest = uniqueFile(base, safeName)
                    FileInputStream(source).use { input ->
                        FileOutputStream(dest).use { out -> input.copyTo(out) }
                    }
                    runOnUiThread {
                        result.success(
                            mapOf(
                                "uri" to Uri.fromFile(dest).toString(),
                                "displayPath" to dest.absolutePath,
                            )
                        )
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    result.error("SAVE_FAILED", e.message ?: "Failed to save file", null)
                }
            }
        }.start()
    }

    private fun launchUriIntent(call: MethodCall, result: MethodChannel.Result, action: String) {
        val uriStr = call.argument<String>("uri")
        val mime = call.argument<String>("mime") ?: "*/*"
        if (uriStr.isNullOrBlank()) {
            result.error("INVALID_ARGS", "uri is required", null)
            return
        }
        try {
            val uri = Uri.parse(uriStr)
            val intent = if (action == Intent.ACTION_SEND) {
                Intent(Intent.ACTION_SEND).apply {
                    type = mime
                    putExtra(Intent.EXTRA_STREAM, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
            } else {
                Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, mime)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
            }
            startActivity(Intent.createChooser(intent, null))
            result.success(true)
        } catch (e: Exception) {
            result.error("INTENT_FAILED", e.message ?: "No app available", null)
        }
    }

    private fun sanitizeName(raw: String): String {
        val base = raw.replace('\\', '/').substringAfterLast('/')
        val cleaned = base.filter { it.code >= 0x20 && it !in "<>:\"/\\|?*" }.trim().trimEnd('.', ' ')
        return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") "file" else cleaned
    }

    private fun uniqueFile(dir: File, name: String): File {
        var candidate = File(dir, name)
        if (!candidate.exists()) return candidate
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var i = 1
        while (candidate.exists()) {
            candidate = File(dir, "$stem ($i)$ext")
            i++
        }
        return candidate
    }
}
