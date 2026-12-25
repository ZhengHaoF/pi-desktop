/// Client-side chunked AES-256-GCM file transfer over Relay HTTP store.
///
/// Mirrors PC `src/agent-host/transfer/transfer-crypto.ts` byte-for-byte:
/// - Plaintext split into `chunkSize` (1 MiB) chunks.
/// - Each encrypted frame: [4B uint32 BE cipherLen][ciphertext][16B GCM tag].
/// - Nonce (12B) = baseNonce (8B) || uint32 BE(chunkIndex).
library;

import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:flutter/services.dart';

import 'remote_connection.dart';

const int transferChunkBytes = 1024 * 1024;
const int transferTagBytes = 16;
const int transferFrameHeaderBytes = 4;
const int transferMaxPlaintextBytes = 100 * 1024 * 1024;

String relayHttpBaseUrl(String wsUrl) {
  final uri = Uri.parse(wsUrl);
  final scheme = uri.scheme == 'wss' ? 'https' : 'http';
  var path = uri.path.replaceFirst(RegExp(r'/ws/?$'), '');
  path = path.replaceFirst(RegExp(r'/+$'), '');
  final portPart = uri.hasPort ? ':${uri.port}' : '';
  return '$scheme://${uri.host}$portPart$path';
}

Uint8List transferChunkNonce(Uint8List baseNonce, int chunkIndex) {
  if (baseNonce.length != 8) {
    throw ArgumentError('baseNonce must be 8 bytes, got ${baseNonce.length}');
  }
  final out = Uint8List(12);
  out.setRange(0, 8, baseNonce);
  ByteData.sublistView(out).setUint32(8, chunkIndex, Endian.big);
  return out;
}

String formatTransferBytes(int bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    return '${(bytes / (1024 * 1024 * 1024)).toStringAsFixed(1)} GB';
  }
  if (bytes >= 1024 * 1024) {
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  }
  if (bytes >= 1024) {
    return '${(bytes / 1024).toStringAsFixed(1)} KB';
  }
  return '$bytes B';
}

class EncryptedTransferMeta {
  final String keyBase64;
  final String baseNonceBase64;
  final int plaintextSize;
  final int encryptedSize;
  final String sha256Hex;

  const EncryptedTransferMeta({
    required this.keyBase64,
    required this.baseNonceBase64,
    required this.plaintextSize,
    required this.encryptedSize,
    required this.sha256Hex,
  });
}

String _toHex(List<int> bytes) =>
    bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();

Future<EncryptedTransferMeta> encryptFileToPath(
  File srcFile,
  File destFile, {
  int chunkSize = transferChunkBytes,
}) async {
  final random = Random.secure();
  final keyBytes = Uint8List.fromList(List.generate(32, (_) => random.nextInt(256)));
  final baseNonce = Uint8List.fromList(List.generate(8, (_) => random.nextInt(256)));
  final algo = AesGcm.with256bits();
  final secretKey = SecretKey(keyBytes);
  final sha = Sha256().newHashSink();

  final reader = await srcFile.open();
  final writer = await destFile.open(mode: FileMode.write);
  var plaintextSize = 0;
  var encryptedSize = 0;
  var chunkIndex = 0;

  try {
    while (true) {
      final chunk = await reader.read(chunkSize);
      if (chunk.isEmpty) break;
      sha.add(chunk);
      plaintextSize += chunk.length;

      final nonce = transferChunkNonce(baseNonce, chunkIndex++);
      final box = await algo.encrypt(chunk, secretKey: secretKey, nonce: nonce);
      final frameLen = box.cipherText.length + box.mac.bytes.length;
      final header = Uint8List(transferFrameHeaderBytes);
      ByteData.sublistView(header).setUint32(0, frameLen, Endian.big);

      await writer.writeFrom(header);
      await writer.writeFrom(box.cipherText);
      await writer.writeFrom(box.mac.bytes);
      encryptedSize += transferFrameHeaderBytes + frameLen;
    }
  } finally {
    await reader.close();
    await writer.close();
  }

  sha.close();
  final digest = await sha.hash();
  return EncryptedTransferMeta(
    keyBase64: base64Encode(keyBytes),
    baseNonceBase64: base64Encode(baseNonce),
    plaintextSize: plaintextSize,
    encryptedSize: encryptedSize,
    sha256Hex: _toHex(digest.bytes),
  );
}

Future<int> decryptFileToPath(
  File srcFile,
  File destFile, {
  required String keyBase64,
  required String baseNonceBase64,
  required String expectedSha256,
  int chunkSize = transferChunkBytes,
}) async {
  final keyBytes = base64Decode(keyBase64);
  final baseNonce = Uint8List.fromList(base64Decode(baseNonceBase64));
  if (keyBytes.length != 32) {
    throw StateError('Invalid transfer key length');
  }
  if (baseNonce.length != 8) {
    throw StateError('Invalid transfer nonce length');
  }
  final algo = AesGcm.with256bits();
  final secretKey = SecretKey(keyBytes);
  final sha = Sha256().newHashSink();
  final maxFrameLen = chunkSize + transferTagBytes;

  final reader = await srcFile.open();
  final writer = await destFile.open(mode: FileMode.write);
  var plaintextSize = 0;
  var chunkIndex = 0;

  try {
    while (true) {
      final header = await reader.read(transferFrameHeaderBytes);
      if (header.isEmpty) break;
      if (header.length < transferFrameHeaderBytes) {
        throw StateError('Truncated transfer frame header');
      }
      final frameLen = ByteData.sublistView(header).getUint32(0, Endian.big);
      if (frameLen < transferTagBytes || frameLen > maxFrameLen) {
        throw StateError('Invalid transfer frame length: $frameLen');
      }
      final frame = await reader.read(frameLen);
      if (frame.length < frameLen) {
        throw StateError('Truncated transfer frame body');
      }
      final cipherText = frame.sublist(0, frameLen - transferTagBytes);
      final macBytes = frame.sublist(frameLen - transferTagBytes);
      final nonce = transferChunkNonce(baseNonce, chunkIndex++);
      final plain = await algo.decrypt(
        SecretBox(cipherText, nonce: nonce, mac: Mac(macBytes)),
        secretKey: secretKey,
      );
      sha.add(plain);
      await writer.writeFrom(plain);
      plaintextSize += plain.length;
    }
  } catch (_) {
    await reader.close();
    await writer.close();
    if (await destFile.exists()) await destFile.delete();
    rethrow;
  }

  await reader.close();
  await writer.close();
  sha.close();
  final digest = await sha.hash();
  final actualSha = _toHex(digest.bytes);
  if (expectedSha256.isNotEmpty && actualSha != expectedSha256.toLowerCase()) {
    if (await destFile.exists()) await destFile.delete();
    throw StateError('文件校验失败（SHA-256 不匹配）');
  }
  return plaintextSize;
}

class PickedLocalFile {
  final String path;
  final String name;
  final int size;
  final String mime;

  const PickedLocalFile({
    required this.path,
    required this.name,
    required this.size,
    required this.mime,
  });
}

class SavedDownloadResult {
  final String uri;
  final String displayPath;

  const SavedDownloadResult({required this.uri, required this.displayPath});
}

class AndroidFileBridge {
  static const _channel = MethodChannel('dev.pidesktop.pi_remote/files');

  static Future<PickedLocalFile?> pickFile() async {
    final res = await _channel.invokeMapMethod<String, dynamic>('pickFile');
    if (res == null) return null;
    return PickedLocalFile(
      path: res['path'] as String,
      name: res['name'] as String? ?? 'file',
      size: (res['size'] as num?)?.toInt() ?? 0,
      mime: res['mime'] as String? ?? 'application/octet-stream',
    );
  }

  static Future<SavedDownloadResult> saveToDownloads({
    required String sourcePath,
    required String fileName,
    required String mime,
  }) async {
    final res = await _channel.invokeMapMethod<String, dynamic>('saveToDownloads', {
      'sourcePath': sourcePath,
      'fileName': fileName,
      'mime': mime,
    });
    if (res == null) throw StateError('保存到下载目录失败');
    return SavedDownloadResult(
      uri: res['uri'] as String,
      displayPath: res['displayPath'] as String? ?? fileName,
    );
  }

  static Future<void> shareFile({required String uri, required String mime}) async {
    await _channel.invokeMethod('shareFile', {'uri': uri, 'mime': mime});
  }

  static Future<void> openFile({required String uri, required String mime}) async {
    await _channel.invokeMethod('openFile', {'uri': uri, 'mime': mime});
  }
}

class MobileTransferOffer {
  final String transferId;
  final String fileName;
  final int size;
  final int encryptedSize;
  final String mime;
  final String sha256;
  final String key;
  final String baseNonce;
  final int chunkSize;
  final String relayHttpUrl;
  final String downloadToken;
  final int expiresAt;
  final String fromLabel;

  const MobileTransferOffer({
    required this.transferId,
    required this.fileName,
    required this.size,
    required this.encryptedSize,
    required this.mime,
    required this.sha256,
    required this.key,
    required this.baseNonce,
    required this.chunkSize,
    required this.relayHttpUrl,
    required this.downloadToken,
    required this.expiresAt,
    required this.fromLabel,
  });

  factory MobileTransferOffer.fromMap(Map<String, dynamic> m) => MobileTransferOffer(
        transferId: m['transferId'] as String? ?? '',
        fileName: m['fileName'] as String? ?? 'file',
        size: (m['size'] as num?)?.toInt() ?? 0,
        encryptedSize: (m['encryptedSize'] as num?)?.toInt() ?? 0,
        mime: m['mime'] as String? ?? 'application/octet-stream',
        sha256: m['sha256'] as String? ?? '',
        key: m['key'] as String? ?? '',
        baseNonce: m['baseNonce'] as String? ?? '',
        chunkSize: (m['chunkSize'] as num?)?.toInt() ?? transferChunkBytes,
        relayHttpUrl: m['relayHttpUrl'] as String? ?? '',
        downloadToken: m['downloadToken'] as String? ?? '',
        expiresAt: (m['expiresAt'] as num?)?.toInt() ?? 0,
        fromLabel: m['fromLabel'] as String? ?? 'PC',
      );
}

/// High-level Relay HTTP ciphertext upload / download helpers for mobile.
class RelayFileTransferClient {
  final RemoteConnection connection;
  final HttpClient _http = HttpClient();

  RelayFileTransferClient(this.connection);

  void close() {
    _http.close(force: true);
  }

  /// Upload a local picked file to Relay (encrypted), then send `transfer.offer` to PC.
  Future<String> sendFileToPc(
    PickedLocalFile picked, {
    void Function(double progress)? onProgress,
  }) async {
    final hostId = connection.hostId;
    if (hostId == null || hostId.isEmpty) {
      throw StateError('尚未连接目标电脑');
    }
    if (picked.size <= 0) {
      throw StateError('无法发送空文件');
    }
    if (picked.size > transferMaxPlaintextBytes) {
      throw StateError('文件超过 100 MB 上限');
    }
    final tmpEnc = File('${Directory.systemTemp.path}/pi_up_${DateTime.now().millisecondsSinceEpoch}.enc');
    try {
      final meta = await encryptFileToPath(File(picked.path), tmpEnc);
      final base = relayHttpBaseUrl(connection.relayUrl);

      final createReq = await _http.postUrl(Uri.parse('$base/transfer'));
      createReq.headers.set('content-type', 'application/json');
      createReq.headers.set('x-pi-role', 'device');
      createReq.headers.set('x-pi-device-id', connection.deviceId);
      createReq.headers.set('x-pi-host-id', hostId);
      final secret = connection.deviceSecret;
      if (secret != null && secret.isNotEmpty) {
        createReq.headers.set('x-pi-device-secret', secret);
      }
      createReq.write(jsonEncode({'size': meta.encryptedSize}));
      final createRes = await createReq.close();
      final createBody = await createRes.transform(utf8.decoder).join();
      if (createRes.statusCode < 200 || createRes.statusCode >= 300) {
        throw StateError('申请中转槽位失败（${createRes.statusCode}）：$createBody');
      }
      final slot = jsonDecode(createBody) as Map<String, dynamic>;
      final id = slot['id'] as String;
      final uploadToken = slot['uploadToken'] as String;
      final downloadToken = slot['downloadToken'] as String;
      final expiresAt = (slot['expiresAt'] as num?)?.toInt() ?? 0;

      final putReq = await _http.putUrl(Uri.parse('$base/transfer/$id'));
      putReq.headers.set('authorization', 'Bearer $uploadToken');
      putReq.contentLength = meta.encryptedSize;
      var sent = 0;
      await for (final chunk in tmpEnc.openRead()) {
        putReq.add(chunk);
        sent += chunk.length;
        onProgress?.call(meta.encryptedSize > 0 ? sent / meta.encryptedSize : 0);
      }
      final putRes = await putReq.close();
      if (putRes.statusCode < 200 || putRes.statusCode >= 300) {
        await _deleteBlob(base, id, uploadToken);
        throw StateError('上传密文失败（${putRes.statusCode}）');
      }

      await connection.request('transfer.offer', {
        'transferId': id,
        'fileName': picked.name,
        'size': meta.plaintextSize,
        'encryptedSize': meta.encryptedSize,
        'mime': picked.mime,
        'sha256': meta.sha256Hex,
        'key': meta.keyBase64,
        'baseNonce': meta.baseNonceBase64,
        'chunkSize': transferChunkBytes,
        'relayHttpUrl': base,
        'downloadToken': downloadToken,
        'expiresAt': expiresAt,
        'channel': 'relay',
        'fromId': connection.deviceId,
        'fromLabel': connection.deviceLabel,
        'fromRole': 'device',
      });
      return id;
    } finally {
      if (await tmpEnc.exists()) await tmpEnc.delete();
      final pickedFile = File(picked.path);
      if (await pickedFile.exists()) await pickedFile.delete();
    }
  }

  /// Download an offer from Relay, decrypt, verify SHA-256, save to `Download/Pi Go/`, DELETE blob.
  Future<SavedDownloadResult> receiveOfferToDownloads(
    MobileTransferOffer offer, {
    void Function(double progress)? onProgress,
  }) async {
    final tmpEnc = File('${Directory.systemTemp.path}/pi_dl_${offer.transferId}.enc');
    final tmpPlain = File('${Directory.systemTemp.path}/pi_dl_${offer.transferId}.plain');
    try {
      final getReq = await _http.getUrl(Uri.parse('${offer.relayHttpUrl}/transfer/${offer.transferId}'));
      getReq.headers.set('authorization', 'Bearer ${offer.downloadToken}');
      final getRes = await getReq.close();
      if (getRes.statusCode < 200 || getRes.statusCode >= 300) {
        throw StateError('下载密文失败（${getRes.statusCode}）');
      }
      final sink = tmpEnc.openWrite();
      var received = 0;
      await for (final chunk in getRes) {
        sink.add(chunk);
        received += chunk.length;
        if (offer.encryptedSize > 0) {
          onProgress?.call((received / offer.encryptedSize).clamp(0.0, 1.0));
        }
      }
      await sink.close();

      await decryptFileToPath(
        tmpEnc,
        tmpPlain,
        keyBase64: offer.key,
        baseNonceBase64: offer.baseNonce,
        expectedSha256: offer.sha256,
        chunkSize: offer.chunkSize,
      );

      final saved = await AndroidFileBridge.saveToDownloads(
        sourcePath: tmpPlain.path,
        fileName: offer.fileName,
        mime: offer.mime,
      );
      await _deleteBlob(offer.relayHttpUrl, offer.transferId, offer.downloadToken);
      await connection.request('transfer.ack', {
        'transferId': offer.transferId,
        'status': 'completed',
      }).catchError((_) => <String, dynamic>{});
      return saved;
    } finally {
      if (await tmpEnc.exists()) await tmpEnc.delete();
      if (await tmpPlain.exists()) await tmpPlain.delete();
    }
  }

  /// Download any allowed PC project file via `transfer.requestFile`.
  Future<SavedDownloadResult> downloadProjectFile(
    String remotePath, {
    void Function(double progress)? onProgress,
  }) async {
    final offerMap = await connection.request('transfer.requestFile', {'path': remotePath});
    final offer = MobileTransferOffer.fromMap(offerMap);
    return receiveOfferToDownloads(offer, onProgress: onProgress);
  }

  Future<void> rejectOffer(MobileTransferOffer offer) async {
    await _deleteBlob(offer.relayHttpUrl, offer.transferId, offer.downloadToken);
    await connection.request('transfer.ack', {
      'transferId': offer.transferId,
      'status': 'rejected',
    }).catchError((_) => <String, dynamic>{});
  }

  Future<void> _deleteBlob(String baseUrl, String id, String token) async {
    try {
      final req = await _http.deleteUrl(Uri.parse('$baseUrl/transfer/$id'));
      req.headers.set('authorization', 'Bearer $token');
      final res = await req.close();
      await res.drain<void>();
    } catch (_) {
      // TTL sweep on Relay cleans up if DELETE fails transiently.
    }
  }
}
