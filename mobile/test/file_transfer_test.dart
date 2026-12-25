import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/core/file_transfer.dart';

void main() {
  test('relayHttpBaseUrl converts ws/wss endpoints cleanly', () {
    expect(relayHttpBaseUrl('ws://82.156.168.149:8788/ws'), 'http://82.156.168.149:8788');
    expect(relayHttpBaseUrl('wss://relay.example.com/ws?role=device'), 'https://relay.example.com');
  });

  test('encryptFileToPath and decryptFileToPath round-trip multi-chunk payloads', () async {
    final dir = await Directory.systemTemp.createTemp('pi_xfer_dart_');
    addTearDown(() => dir.delete(recursive: true));

    final src = File('${dir.path}/sample.bin');
    final enc = File('${dir.path}/sample.enc');
    final out = File('${dir.path}/sample.out');
    final data = Uint8List(1024 * 1024 + 12345);
    for (var i = 0; i < data.length; i++) {
      data[i] = (i * 29 + 3) & 0xff;
    }
    await src.writeAsBytes(data);

    final meta = await encryptFileToPath(src, enc);
    expect(meta.plaintextSize, data.length);
    expect(meta.encryptedSize, greaterThan(data.length));

    final decSize = await decryptFileToPath(
      enc,
      out,
      keyBase64: meta.keyBase64,
      baseNonceBase64: meta.baseNonceBase64,
      expectedSha256: meta.sha256Hex,
    );
    expect(decSize, data.length);
    expect(await out.readAsBytes(), data);

    await expectLater(
      () => decryptFileToPath(
        enc,
        File('${dir.path}/bad.out'),
        keyBase64: meta.keyBase64,
        baseNonceBase64: meta.baseNonceBase64,
        expectedSha256: '0' * 64,
      ),
      throwsA(isA<StateError>()),
    );
  });
}
