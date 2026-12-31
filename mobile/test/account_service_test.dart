/// Official account client tests: request shapes for every `/v1/auth/*` and
/// `/v1/devices/*` call, token persistence, transparent 401 refresh, and the
/// contract's error-code mapping. No sockets, no platform channels.
library;

import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/core/account_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

class FakeTransport implements HttpTransport {
  FakeTransport(this.responses);

  final List<AccountHttpResponse> responses;
  final List<AccountHttpRequest> requests = [];
  int _index = 0;

  @override
  Future<AccountHttpResponse> send(AccountHttpRequest request) async {
    requests.add(request);
    final response = _index < responses.length ? responses[_index] : responses.last;
    _index += 1;
    return response;
  }
}

AccountHttpResponse jsonResponse(int statusCode, Object body) =>
    AccountHttpResponse(statusCode, jsonEncode(body));

AccountHttpResponse errorResponse(int statusCode, String code, [String message = 'nope']) =>
    jsonResponse(statusCode, {
      'error': {'code': code, 'message': message},
    });

Map<String, dynamic> decodeBody(AccountHttpRequest request) {
  final body = request.body;
  expect(body, isNotNull, reason: '${request.method} ${request.url} carries no body');
  return jsonDecode(body!) as Map<String, dynamic>;
}

AccountService buildService(
  FakeTransport transport, {
  TokenStorage? storage,
}) =>
    AccountService(
      transport: transport,
      tokenStorage: storage ?? MemoryTokenStorage(),
      deviceIdProvider: () async => 'android-1',
      deviceLabelProvider: () async => 'Pixel 8 · Android 15',
    );

MemoryTokenStorage signedInStorage() => MemoryTokenStorage({
      'account.accessToken': 'access-1',
      'account.refreshToken': 'refresh-1',
      'account.deviceToken': 'device-1',
    });

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('toWsUrl', () {
    test('maps the HTTP API base onto the relay WebSocket path', () {
      expect(toWsUrl('https://relay.infocloud.top'), 'wss://relay.infocloud.top/ws');
      expect(toWsUrl('https://relay.infocloud.top/'), 'wss://relay.infocloud.top/ws');
      expect(toWsUrl('http://127.0.0.1:8788'), 'ws://127.0.0.1:8788/ws');
      expect(toWsUrl('  http://127.0.0.1:8788///  '), 'ws://127.0.0.1:8788/ws');
      expect(toWsUrl('wss://relay.example.com/ws'), 'wss://relay.example.com/ws');
      expect(toWsUrl(''), '');
    });
  });

  group('register', () {
    test('posts the normalized email and caches metadata for verification', () async {
      final transport = FakeTransport([
        jsonResponse(201, {
          'ok': true,
          'user': {'id': 'user-1', 'email': 'a@b.com', 'emailVerified': false, 'createdAt': 1700},
          'verificationRequired': true,
        }),
      ]);
      final service = buildService(transport);

      final user = await service.register(email: ' A@B.com ', password: 'secret123');

      expect(user.id, 'user-1');
      expect(user.email, 'a@b.com');
      expect(user.emailVerified, isFalse);
      final request = transport.requests.single;
      expect(request.method, 'POST');
      expect(request.url.path, '/v1/auth/register');
      expect(request.url.host, 'relay.infocloud.top');
      expect(decodeBody(request), {'email': 'a@b.com', 'password': 'secret123'});
      // 注册后仅缓存非敏感元数据，token 要等登录。
      expect(await service.loadSession(), isNull);
      expect(await service.loadCachedEmail(), 'a@b.com');
    });
  });

  group('email verification', () {
    test('verifyEmail posts the token', () async {
      final transport = FakeTransport([
        jsonResponse(200, {'ok': true, 'verified': true}),
      ]);
      await buildService(transport).verifyEmail(token: ' token-1 ');

      expect(transport.requests.single.url.path, '/v1/auth/verify-email');
      expect(decodeBody(transport.requests.single), {'token': 'token-1'});
    });

    test('resendVerification posts the email and tolerates an unknown address', () async {
      final transport = FakeTransport([
        jsonResponse(200, {'ok': true}),
      ]);
      await buildService(transport).resendVerification(email: 'X@Y.com');

      expect(transport.requests.single.url.path, '/v1/auth/resend-verification');
      expect(decodeBody(transport.requests.single), {'email': 'x@y.com'});
    });
  });

  group('login', () {
    test('registers this phone as a device and persists all three tokens', () async {
      final transport = FakeTransport([
        jsonResponse(200, {
          'user': {'id': 'user-1', 'email': 'a@b.com', 'emailVerified': true, 'createdAt': 1700},
          'accessToken': 'access-1',
          'accessTokenExpiresAt': 1700000000000,
          'refreshToken': 'refresh-1',
          'deviceToken': 'device-1',
          'devices': [
            {
              'deviceId': 'host-1',
              'role': 'host',
              'label': 'Work-PC',
              'e2eePublicKey': 'pk-1',
              'online': true,
              'lastSeenAt': 1700000000000,
              'createdAt': 1,
            },
            {'deviceId': 'android-1', 'role': 'device', 'online': true, 'createdAt': 2},
          ],
        }),
      ]);
      final storage = MemoryTokenStorage();
      final service = buildService(transport, storage: storage);

      final result = await service.login(email: 'A@b.com', password: 'secret123');

      final body = decodeBody(transport.requests.single);
      expect(transport.requests.single.url.path, '/v1/auth/login');
      expect(body['email'], 'a@b.com');
      expect(body['deviceId'], 'android-1');
      expect(body['role'], 'device');
      expect(body['label'], 'Pixel 8 · Android 15');
      expect(body['password'], 'secret123');
      expect(result.user.email, 'a@b.com');
      expect(result.devices, hasLength(2));
      expect(result.devices.first.isHost, isTrue);
      expect(result.devices.first.e2eePublicKey, 'pk-1');
      expect(storage.values['account.accessToken'], 'access-1');
      expect(storage.values['account.refreshToken'], 'refresh-1');
      expect(storage.values['account.deviceToken'], 'device-1');

      final session = await service.loadSession();
      expect(session, isNotNull);
      expect(session!.email, 'a@b.com');
      expect(session.userId, 'user-1');
      expect(session.apiUrl, defaultOfficialAccountUrl);
      expect(session.deviceToken, 'device-1');
      expect(session.wsUrl, 'wss://relay.infocloud.top/ws');
    });

    test('honours a custom server URL for both API and WebSocket', () async {
      final transport = FakeTransport([
        jsonResponse(200, {
          'user': {'id': 'user-1', 'email': 'a@b.com', 'emailVerified': true, 'createdAt': 0},
          'accessToken': 'a',
          'refreshToken': 'r',
          'deviceToken': 'd',
        }),
      ]);
      final service = buildService(transport);

      await service.login(email: 'a@b.com', password: 'secret123', apiUrl: 'http://192.168.1.5:8788/');

      expect(transport.requests.single.url.toString(), 'http://192.168.1.5:8788/v1/auth/login');
      final session = await service.loadSession();
      expect(session!.apiUrl, 'http://192.168.1.5:8788');
      expect(session.wsUrl, 'ws://192.168.1.5:8788/ws');
    });
  });

  group('authenticated requests', () {
    test('sends the bearer token and parses the device list', () async {
      SharedPreferences.setMockInitialValues({
        'account.email': 'a@b.com',
        'account.userId': 'user-1',
        'account.mode': 'official',
        'account.apiUrl': defaultOfficialAccountUrl,
      });
      final storage = signedInStorage();
      final transport = FakeTransport([
        jsonResponse(200, {
          'devices': [
            {'deviceId': 'host-1', 'role': 'host', 'label': 'Work-PC', 'online': false, 'createdAt': 1},
          ],
        }),
      ]);
      final devices = await buildService(transport, storage: storage).listDevices();

      expect(devices.single.deviceId, 'host-1');
      expect(devices.single.displayName, 'Work-PC');
      expect(devices.single.online, isFalse);
      expect(transport.requests.single.headers['authorization'], 'Bearer access-1');
    });

    test('refreshes once on 401 and retries with the rotated access token', () async {
      SharedPreferences.setMockInitialValues({
        'account.email': 'a@b.com',
        'account.userId': 'user-1',
        'account.mode': 'official',
        'account.apiUrl': defaultOfficialAccountUrl,
      });
      final storage = signedInStorage();
      final transport = FakeTransport([
        errorResponse(401, 'invalid_token', 'access token expired'),
        jsonResponse(200, {
          'accessToken': 'access-2',
          'refreshToken': 'refresh-2',
          'user': {'id': 'user-1', 'email': 'a@b.com', 'emailVerified': true, 'createdAt': 0},
        }),
        jsonResponse(200, {
          'devices': [
            {'deviceId': 'android-1', 'role': 'device', 'online': true, 'createdAt': 2},
          ],
        }),
      ]);
      final devices = await buildService(transport, storage: storage).listDevices();

      expect(devices.single.deviceId, 'android-1');
      expect(transport.requests, hasLength(3));
      expect(transport.requests[1].url.path, '/v1/auth/refresh');
      expect(decodeBody(transport.requests[1]), {'refreshToken': 'refresh-1'});
      expect(transport.requests[2].headers['authorization'], 'Bearer access-2');
      expect(storage.values['account.accessToken'], 'access-2');
      expect(storage.values['account.refreshToken'], 'refresh-2');
      // 设备凭证不随 access token 轮换而丢失。
      expect(storage.values['account.deviceToken'], 'device-1');
    });

    test('clears the session when the refresh token is rejected', () async {
      SharedPreferences.setMockInitialValues({
        'account.email': 'a@b.com',
        'account.mode': 'official',
      });
      final storage = signedInStorage();
      final transport = FakeTransport([
        errorResponse(401, 'invalid_token', 'expired'),
        errorResponse(401, 'invalid_refresh_token', 'gone'),
      ]);
      final service = buildService(transport, storage: storage);

      await expectLater(
        service.listDevices(),
        throwsA(isA<AccountException>()
            .having((e) => e.code, 'code', AccountErrorCodes.invalidRefreshToken)
            .having((e) => e.friendlyMessage, 'message', contains('重新登录'))),
      );
      expect(storage.values, isEmpty);
      expect(await service.loadSession(), isNull);
    });

    test('requires a stored access token before calling the API', () async {
      final transport = FakeTransport([jsonResponse(200, {})]);
      await expectLater(
        buildService(transport).listDevices(),
        throwsA(isA<AccountException>()
            .having((e) => e.code, 'code', AccountErrorCodes.notSignedIn)),
      );
      expect(transport.requests, isEmpty);
    });
  });

  group('session lifecycle', () {
    test('logout revokes server-side and wipes local tokens + metadata', () async {
      SharedPreferences.setMockInitialValues({
        'account.email': 'a@b.com',
        'account.userId': 'user-1',
        'account.mode': 'official',
        'account.apiUrl': defaultOfficialAccountUrl,
      });
      final storage = signedInStorage();
      final transport = FakeTransport([
        jsonResponse(200, {'ok': true}),
      ]);
      final service = buildService(transport, storage: storage);

      await service.logout();

      final request = transport.requests.single;
      expect(request.url.path, '/v1/auth/logout');
      expect(request.headers['authorization'], 'Bearer access-1');
      expect(decodeBody(request), {'refreshToken': 'refresh-1'});
      expect(storage.values, isEmpty);
      expect(await service.loadSession(), isNull);
      expect(await service.loadCachedEmail(), isNull);
    });

    test('forgotPassword posts the email and resetPassword clears local state', () async {
      SharedPreferences.setMockInitialValues({'account.mode': 'official'});
      final storage = signedInStorage();
      final transport = FakeTransport([
        jsonResponse(200, {'ok': true}),
        jsonResponse(200, {'ok': true}),
      ]);
      final service = buildService(transport, storage: storage);

      await service.forgotPassword(email: 'A@B.com');
      expect(transport.requests.first.url.path, '/v1/auth/password/forgot');
      expect(decodeBody(transport.requests.first), {'email': 'a@b.com'});

      await service.resetPassword(token: 'tok', newPassword: 'newsecret123');
      expect(transport.requests.last.url.path, '/v1/auth/password/reset');
      expect(decodeBody(transport.requests.last), {'token': 'tok', 'newPassword': 'newsecret123'});
      // 服务端会撤销全部设备，本地也必须回到未登录。
      expect(storage.values, isEmpty);
      expect(await service.loadSession(), isNull);
    });
  });

  group('device management', () {
    test('removeDevice sends DELETE /v1/devices/:deviceId', () async {
      SharedPreferences.setMockInitialValues({
        'account.mode': 'official',
        'account.apiUrl': defaultOfficialAccountUrl,
      });
      final storage = signedInStorage();
      final transport = FakeTransport([
        jsonResponse(200, {'ok': true, 'revoked': true}),
      ]);

      await buildService(transport, storage: storage).removeDevice('android-2');

      final request = transport.requests.single;
      expect(request.method, 'DELETE');
      expect(request.url.path, '/v1/devices/android-2');
      expect(request.headers['authorization'], 'Bearer access-1');
    });

    test('deleteAccount confirms with the password and clears the session', () async {
      SharedPreferences.setMockInitialValues({
        'account.mode': 'official',
        'account.apiUrl': defaultOfficialAccountUrl,
      });
      final storage = signedInStorage();
      final transport = FakeTransport([
        jsonResponse(200, {'ok': true}),
      ]);
      final service = buildService(transport, storage: storage);

      await service.deleteAccount(password: 'secret123');

      final request = transport.requests.single;
      expect(request.method, 'DELETE');
      expect(request.url.path, '/v1/account');
      expect(decodeBody(request), {'password': 'secret123'});
      expect(storage.values, isEmpty);
      expect(await service.loadSession(), isNull);
    });
  });

  group('error mapping', () {
    test('maps every contract error code to friendly copy', () async {
      final cases = <String, ({int status, String code, String messageFragment, Future<void> Function(AccountService) call})>{
        'email_not_verified': (
          status: 403,
          code: 'email_not_verified',
          messageFragment: '邮箱尚未验证',
          call: (s) => s.login(email: 'a@b.com', password: 'secret123'),
        ),
        'invalid_credentials': (
          status: 401,
          code: 'invalid_credentials',
          messageFragment: '邮箱或密码不正确',
          call: (s) => s.login(email: 'a@b.com', password: 'wrongpass'),
        ),
        'email_exists': (
          status: 409,
          code: 'email_exists',
          messageFragment: '已注册',
          call: (s) => s.register(email: 'a@b.com', password: 'secret123'),
        ),
        'device_limit_reached': (
          status: 409,
          code: 'device_limit_reached',
          messageFragment: '上限',
          call: (s) => s.login(email: 'a@b.com', password: 'secret123'),
        ),
        'invalid_token': (
          status: 400,
          code: 'invalid_token',
          messageFragment: '无效',
          call: (s) => s.verifyEmail(token: 'bad'),
        ),
        'rate_limited': (
          status: 429,
          code: 'rate_limited',
          messageFragment: '频繁',
          call: (s) => s.resendVerification(email: 'a@b.com'),
        ),
      };

      for (final entry in cases.entries) {
        final transport = FakeTransport([
          errorResponse(entry.value.status, entry.value.code, 'server said no'),
        ]);
        final service = buildService(transport);
        try {
          await entry.value.call(service);
          fail('expected AccountException for ${entry.key}');
        } on AccountException catch (err) {
          expect(err.code, entry.value.code, reason: entry.key);
          expect(err.statusCode, entry.value.status, reason: entry.key);
          expect(err.friendlyMessage, contains(entry.value.messageFragment), reason: entry.key);
        }
      }
    });

    test('unmapped codes fall back to the server message', () async {
      final transport = FakeTransport([
        errorResponse(400, 'weird_code', 'server said no'),
      ]);
      try {
        await buildService(transport).verifyEmail(token: 'bad');
        fail('expected AccountException');
      } on AccountException catch (err) {
        expect(err.code, 'weird_code');
        expect(err.friendlyMessage, 'server said no');
        expect(err.toString(), 'server said no');
      }
    });
  });

  group('storage契約', () {
    test('SecureTokenStorage is injectable and MemoryTokenStorage round-trips', () async {
      final storage = MemoryTokenStorage();
      expect(await storage.read('k'), isNull);
      await storage.write('k', 'v');
      expect(await storage.read('k'), 'v');
      await storage.write('k', '');
      expect(await storage.read('k'), isNull);

      // 默认实现是 keystore 版本，但只在真正登录时才会触碰平台通道。
      const secure = SecureTokenStorage();
      expect(secure, isA<TokenStorage>());
    });
  });
}
