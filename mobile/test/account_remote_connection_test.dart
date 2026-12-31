/// Account-mode RemoteConnection tests: `hello.auth.deviceToken`, hello_ack
/// identity/host parsing, relay-pushed `account.devices.changed`, same-account
/// trust (no QR pin) with E2EE still on, and 4003 auth revocation as terminal.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/core/e2ee.dart';
import 'package:pi_remote/core/host_store.dart';
import 'package:pi_remote/core/remote_connection.dart';
import 'package:shared_preferences/shared_preferences.dart';

const String relayUrl = 'ws://127.0.0.1:1/ws';

RemoteConnection accountConnection({
  String? deviceToken = 'device-token-1',
  String? targetHostId,
  void Function()? onAccountRevoked,
}) =>
    RemoteConnection(
      relayUrl: relayUrl,
      deviceId: 'android-1',
      deviceLabel: 'Pixel 8 · Android 15',
      deviceToken: deviceToken,
      targetHostId: targetHostId,
      onAccountRevokedCallback: onAccountRevoked,
    );

RemoteConnection qrConnection({String? pairingToken, String? targetHostId}) => RemoteConnection(
      relayUrl: relayUrl,
      deviceId: 'android-1',
      deviceLabel: 'Pixel 8 · Android 15',
      pairingToken: pairingToken,
      targetHostId: targetHostId,
    );

Map<String, dynamic> helloAck({
  String hostId = 'host-1',
  bool cipherRequired = false,
  String? hostPub,
  String userId = 'user-1',
  List<Map<String, dynamic>>? devices,
}) =>
    {
      'kind': 'hello_ack',
      'hostId': hostId,
      'cipherRequired': cipherRequired,
      'userId': userId,
      'hosts': [
        {
          'id': hostId,
          'label': 'Work-PC',
          'online': true,
          'lastSeenAt': 1700000000000,
          'e2eePub': ?hostPub,
        },
      ],
      'accountDevices': ?devices,
    };

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('hello auth', () {
    test('account mode carries deviceToken instead of a pairing secret', () {
      final account = accountConnection();
      expect(account.isAccountMode, isTrue);
      expect(account.buildAuth(null), {'deviceToken': 'device-token-1'});
      expect(account.buildAuth('stale-secret')['deviceToken'], 'device-token-1');
    });

    test('QR mode keeps deviceSecret/pairingToken and never claims account mode', () {
      final qr = qrConnection(pairingToken: 'one-time');
      expect(qr.isAccountMode, isFalse);
      final auth = qr.buildAuth('long-term');
      expect(auth, {'deviceSecret': 'long-term', 'pairingToken': 'one-time'});
      expect(auth.containsKey('deviceToken'), isFalse);
    });
  });

  group('hello_ack', () {
    test('parses userId, hosts (e2eePub/online/lastSeen) and accountDevices', () async {
      final connection = accountConnection(targetHostId: 'host-1');

      connection.applyPayloadForTest(helloAck(hostPub: 'pk-host', devices: [
        {
          'deviceId': 'host-1',
          'role': 'host',
          'label': 'Work-PC',
          'e2eePublicKey': 'pk-host',
          'online': true,
          'lastSeenAt': 1700000000000,
          'createdAt': 1,
        },
        {'deviceId': 'android-1', 'role': 'device', 'online': true, 'createdAt': 2},
      ]));
      await connection.pendingHandshake;

      expect(connection.userId, 'user-1');
      expect(connection.hostId, 'host-1');
      final host = connection.knownHosts.single;
      expect(host.id, 'host-1');
      expect(host.label, 'Work-PC');
      expect(host.e2eePub, 'pk-host');
      expect(host.online, isTrue);
      expect(host.lastSeenAt, 1700000000000);
      expect(connection.accountDevices, hasLength(2));
      expect(connection.accountDevices.where((d) => d.isHost), hasLength(1));
      expect(connection.isReady, isTrue);
      connection.disconnect();
    });
  });

  group('account.devices.changed', () {
    test('replaces the live host directory and notifies listeners', () async {
      final connection = accountConnection(targetHostId: 'host-1');
      final snapshots = <List<RemoteHostInfo>>[];
      final sub = connection.onHostsChanged.listen(snapshots.add);
      addTearDown(sub.cancel);

      connection.applyPayloadForTest({
        'kind': 'account.devices.changed',
        'devices': [
          {
            'deviceId': 'host-2',
            'role': 'host',
            'label': 'Home-PC',
            'e2eePublicKey': 'pk-home',
            'online': false,
            'lastSeenAt': 42,
            'createdAt': 3,
          },
          {'deviceId': 'android-1', 'role': 'device', 'online': true, 'createdAt': 2},
        ],
      });
      await Future<void>.delayed(Duration.zero);

      expect(connection.knownHosts.single.id, 'host-2');
      expect(connection.knownHosts.single.online, isFalse);
      expect(connection.knownHosts.single.e2eePub, 'pk-home');
      expect(connection.accountDevices.map((d) => d.deviceId), ['host-2', 'android-1']);
      expect(snapshots, isNotEmpty);
      expect(snapshots.last.single.label, 'Home-PC');
      connection.disconnect();
    });
  });

  group('same-account trust', () {
    test('account mode accepts the relay-provided host key without a QR pin, E2EE still runs', () async {
      // 上一次扫码钉扎过另一把公钥：账号模式必须忽略它（relay 按账号认证
      // 主机公钥），但仍要跑完整的 X25519 + AES-GCM 握手。
      final stale = await E2eeKeyPair.generate();
      await savePinnedHostPub('host-1', stale.publicKey, relayUrl: relayUrl);
      final hostKeys = await E2eeKeyPair.generate();
      final connection = accountConnection(targetHostId: 'host-1');
      await connection.seedDeviceKeysForTest();

      expect(await connection.verifyHostPin('host-1', hostKeys.publicKey), isTrue);
      // 钉扎记录不被账号链路覆盖（保留给扫码链路）。
      expect(await loadPinnedHostPub('host-1', relayUrl: relayUrl), stale.publicKey);

      connection.applyPayloadForTest(helloAck(cipherRequired: true, hostPub: hostKeys.publicKey));
      await connection.pendingHandshake;

      expect(connection.handshakeError, isNull);
      expect(connection.cipherReady, isTrue, reason: '信任账号主机不等于放弃端到端加密');
      expect(connection.isReady, isTrue);
      connection.disconnect();
    });

    test('QR mode still enforces the pinned host key (TOFU) and refuses a swap', () async {
      final pinned = await E2eeKeyPair.generate();
      final rotated = await E2eeKeyPair.generate();
      await savePinnedHostPub('host-1', pinned.publicKey, relayUrl: relayUrl);
      final connection = qrConnection();

      expect(await connection.verifyHostPin('host-1', rotated.publicKey), isFalse);
      expect(await connection.verifyHostPin('host-1', pinned.publicKey), isTrue);
      // 首次见到的主机公钥照常落盘。
      expect(await connection.verifyHostPin('host-9', rotated.publicKey), isTrue);
      expect(await loadPinnedHostPub('host-9', relayUrl: relayUrl), rotated.publicKey);
      connection.disconnect();
    });
  });

  group('4003 auth revocation', () {
    test('account close with a revocation reason is terminal and fires the callback', () async {
      var revokedCalls = 0;
      final connection = accountConnection(onAccountRevoked: () => revokedCalls += 1);
      final events = <void>[];
      final sub = connection.onAccountRevoked.listen(events.add);
      addTearDown(sub.cancel);

      connection.handleLinkDownForTest(4003, 'device revoked');
      await Future<void>.delayed(Duration.zero);

      expect(connection.accountAuthRevoked, isTrue);
      expect(connection.isTerminalFailure, isTrue);
      expect(connection.autoReconnectEnabled, isFalse, reason: '终端失败必须停止自动重连');
      expect(connection.lastFailureWasPairingReject, isFalse, reason: '这不是扫码恢复路径');
      expect(revokedCalls, 1);
      expect(events, hasLength(1));
      expect(connection.describeLastFailure(), contains('重新登录'));
      connection.disconnect();
    });

    test('every contract revocation reason maps to a re-login message', () {
      for (final reason in [
        'device revoked',
        'password reset',
        'account deleted',
        'account auth failed',
      ]) {
        expect(RemoteConnection.isAccountAuthRevoked(4003, reason), isTrue, reason: reason);
        expect(RemoteConnection.accountRevokedMessage(reason), isNotNull, reason: reason);
      }
      expect(RemoteConnection.accountRevokedMessage('device revoked'), contains('移除'));
      expect(RemoteConnection.accountRevokedMessage('password reset'), contains('重新登录'));
      expect(RemoteConnection.accountRevokedMessage('account auth failed'), contains('重新登录'));
      expect(RemoteConnection.isAccountAuthRevoked(4003, 'pairing required'), isFalse);
      expect(RemoteConnection.isAccountAuthRevoked(4003, 'pairing token rejected: pairing consumed'), isFalse);
      expect(RemoteConnection.isAccountAuthRevoked(4002, 'device revoked'), isFalse);
      expect(RemoteConnection.isAccountAuthRevoked(null, null), isFalse);
    });

    test('pairing 4003 stays a pairing failure (not an account revocation)', () async {
      final connection = qrConnection(pairingToken: 'one-time');
      connection.handleLinkDownForTest(4003, 'pairing token rejected: pairing consumed');

      expect(connection.accountAuthRevoked, isFalse);
      expect(connection.isTerminalFailure, isTrue);
      expect(connection.lastFailureWasPairingReject, isTrue);
      expect(connection.describeLastFailure(), contains('配对二维码'));
      connection.disconnect();
    });

    test('recoverable close codes keep auto-reconnect alive', () async {
      final connection = accountConnection();
      connection.handleLinkDownForTest(4002, 'protocol error');

      expect(connection.accountAuthRevoked, isFalse);
      expect(connection.isTerminalFailure, isFalse);
      expect(connection.autoReconnectEnabled, isTrue);
      connection.disconnect();
    });
  });
}
