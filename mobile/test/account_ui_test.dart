/// Widget tests for the official-account entry points: the connect page's
/// segmented switcher (account form vs the untouched QR tab), the signed-in
/// banner, and the settings account card (email / devices / sign-out / delete).
library;

import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/core/account_service.dart';
import 'package:pi_remote/core/app_theme.dart';
import 'package:pi_remote/core/remote_connection.dart';
import 'package:pi_remote/pages/connect_page.dart';
import 'package:pi_remote/pages/settings_page.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _FakeTransport implements HttpTransport {
  _FakeTransport(this.responses);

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

AccountService _service(HttpTransport transport, TokenStorage storage) => AccountService(
      transport: transport,
      tokenStorage: storage,
      deviceIdProvider: () async => 'android-1',
      deviceLabelProvider: () async => 'Pixel 8 · Android 15',
    );

MemoryTokenStorage _signedInStorage() => MemoryTokenStorage({
      'account.accessToken': 'access-1',
      'account.refreshToken': 'refresh-1',
      'account.deviceToken': 'device-token-1',
    });

void _seedAccountMetadata() => SharedPreferences.setMockInitialValues({
      'account.mode': 'official',
      'account.email': 'user@example.com',
      'account.userId': 'user-1',
      'account.apiUrl': defaultOfficialAccountUrl,
    });

class _AccountModeConnection extends RemoteConnection {
  _AccountModeConnection()
      : super(
          relayUrl: 'wss://relay.infocloud.top/ws',
          deviceId: 'android-1',
          deviceLabel: 'Pixel 8 · Android 15',
          deviceToken: 'device-token-1',
        );

  @override
  Future<Map<String, dynamic>> request(String method, Object? params) async => <String, dynamic>{};
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('ConnectPage defaults to the account tab and keeps the QR tab intact', (tester) async {
    SharedPreferences.setMockInitialValues({});
    await tester.pumpWidget(MaterialApp(theme: buildAppTheme(), home: const ConnectPage()));
    await tester.pumpAndSettle();

    // 账号登录是默认入口：登录表单 + 可折叠的服务器地址。
    expect(find.text('账号登录'), findsOneWidget);
    expect(find.text('扫码 / 自建'), findsOneWidget);
    expect(find.text('登录'), findsWidgets);
    expect(find.text('注册'), findsOneWidget);
    expect(find.text('忘记密码'), findsOneWidget);
    expect(find.text('邮箱'), findsOneWidget);
    expect(find.text('密码'), findsOneWidget);
    expect(find.text('登录并连接'), findsOneWidget);
    expect(find.text('高级：账号服务器地址'), findsOneWidget);
    expect(find.text('扫描电脑屏幕上的二维码'), findsNothing);

    // 切回扫码页签：原有二维码 + 手动配置入口原样保留。
    await tester.tap(find.text('扫码 / 自建'));
    await tester.pumpAndSettle();
    expect(find.text('扫描电脑屏幕上的二维码'), findsOneWidget);
    expect(find.text('手动配置与设备标识'), findsOneWidget);
    expect(find.text('登录并连接'), findsNothing);

    // 高级服务器地址折叠展开后显示默认官方地址。
    await tester.tap(find.text('账号登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('高级：账号服务器地址'));
    await tester.pumpAndSettle();
    expect(find.text('服务器地址'), findsOneWidget);
    expect(find.textContaining(defaultOfficialAccountUrl), findsWidgets);
  });

  testWidgets('ConnectPage forgot-password flow mails a token and then resets', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final transport = _FakeTransport([
      AccountHttpResponse(200, jsonEncode({'ok': true})),
      AccountHttpResponse(200, jsonEncode({'ok': true})),
    ]);
    await tester.pumpWidget(MaterialApp(
      theme: buildAppTheme(),
      home: ConnectPage(
        accountService: _service(transport, MemoryTokenStorage()),
        autoConnectAccount: false,
      ),
    ));
    await tester.pumpAndSettle();

    await tester.tap(find.text('忘记密码'));
    await tester.pumpAndSettle();
    await tester.enterText(find.widgetWithText(TextField, '邮箱'), 'user@example.com');
    await tester.tap(find.text('发送重置邮件'));
    await tester.pumpAndSettle();

    expect(transport.requests.first.url.path, '/v1/auth/password/forgot');
    // 发出重置邮件后才出现 token + 新密码输入框。
    expect(find.text('重置 token（邮件中）'), findsOneWidget);

    await tester.enterText(find.widgetWithText(TextField, '重置 token（邮件中）'), 'reset-token-1');
    await tester.enterText(find.widgetWithText(TextField, '新密码'), 'newsecret123');
    await tester.tap(find.text('重置密码'));
    await tester.pumpAndSettle();

    expect(transport.requests.last.url.path, '/v1/auth/password/reset');
    expect(
      jsonDecode(transport.requests.last.body!),
      {'token': 'reset-token-1', 'newPassword': 'newsecret123'},
    );
    expect(find.text('密码已重置，请用新密码登录'), findsOneWidget);
  });

  testWidgets('ConnectPage register flow surfaces the verification notice and verifies a token', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final transport = _FakeTransport([
      AccountHttpResponse(
        201,
        jsonEncode({
          'ok': true,
          'user': {'id': 'user-1', 'email': 'user@example.com', 'emailVerified': false, 'createdAt': 1},
          'verificationRequired': true,
        }),
      ),
      AccountHttpResponse(200, jsonEncode({'ok': true, 'verified': true})),
    ]);
    await tester.pumpWidget(MaterialApp(
      theme: buildAppTheme(),
      home: ConnectPage(
        accountService: _service(transport, MemoryTokenStorage()),
        autoConnectAccount: false,
      ),
    ));
    await tester.pumpAndSettle();

    await tester.tap(find.text('注册'));
    await tester.pumpAndSettle();
    await tester.enterText(find.widgetWithText(TextField, '邮箱'), 'User@Example.com');
    await tester.enterText(find.widgetWithText(TextField, '密码'), 'secret123');
    await tester.enterText(find.widgetWithText(TextField, '确认密码'), 'secret123');
    await tester.tap(find.text('注册账号'));
    await tester.pumpAndSettle();

    expect(transport.requests.first.url.path, '/v1/auth/register');
    expect(
      jsonDecode(transport.requests.first.body!),
      {'email': 'user@example.com', 'password': 'secret123'},
    );
    // 邮箱验证是登录前的强制步骤：弹窗式提示 + 重发 + 直接粘 token 验证。
    expect(find.text('验证 token（可选）'), findsOneWidget);
    expect(find.text('重新发送验证邮件'), findsOneWidget);

    await tester.enterText(find.widgetWithText(TextField, '验证 token（可选）'), 'verify-token-1');
    await tester.tap(find.text('验证'));
    await tester.pumpAndSettle();

    expect(transport.requests.last.url.path, '/v1/auth/verify-email');
    expect(jsonDecode(transport.requests.last.body!), {'token': 'verify-token-1'});
    expect(find.text('邮箱验证成功，请使用密码登录'), findsOneWidget);
  });

  testWidgets('ConnectPage shows the signed-in account banner when a session is stored', (tester) async {
    _seedAccountMetadata();
    final storage = _signedInStorage();
    await tester.pumpWidget(MaterialApp(
      theme: buildAppTheme(),
      home: ConnectPage(
        accountService: _service(_FakeTransport([]), storage),
        autoConnectAccount: false,
      ),
    ));
    await tester.pumpAndSettle();

    expect(find.text('user@example.com'), findsOneWidget);
    expect(find.text('官方账号已登录'), findsOneWidget);
    expect(find.text('进入我的电脑'), findsOneWidget);
    expect(find.text('退出登录'), findsOneWidget);
    expect(find.text('登录并连接'), findsNothing);
  });

  testWidgets('SettingsPage account card lists devices and offers sign out / delete', (tester) async {
    _seedAccountMetadata();
    final transport = _FakeTransport([
      AccountHttpResponse(
        200,
        jsonEncode({
          'devices': [
            {
              'deviceId': 'host-1',
              'role': 'host',
              'label': 'Work-PC',
              'online': true,
              'createdAt': 1,
            },
            {'deviceId': 'android-1', 'role': 'device', 'online': true, 'createdAt': 2},
          ],
        }),
      ),
    ]);
    final storage = _signedInStorage();
    final connection = _AccountModeConnection();
    addTearDown(connection.disconnect);

    await tester.pumpWidget(MaterialApp(
      theme: buildAppTheme(),
      home: SettingsPage(
        connection: connection,
        accountService: _service(transport, storage),
      ),
    ));
    await tester.pumpAndSettle();

    expect(find.text('官方账号'), findsOneWidget);
    expect(find.text('user@example.com'), findsOneWidget);
    expect(find.text('Work-PC'), findsOneWidget);
    expect(find.text('退出登录'), findsOneWidget);
    expect(find.text('注销账号'), findsOneWidget);

    // 注销账号必须先过密码确认弹窗。
    await tester.tap(find.text('注销账号'));
    await tester.pumpAndSettle();
    expect(find.text('账号与全部已登录设备将被删除，且无法恢复。请输入账号密码确认。'), findsOneWidget);
    expect(find.text('账号密码'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(find.text('官方账号'), findsOneWidget);
  });

  testWidgets('SettingsPage sign out revokes the session and returns to the connect page', (tester) async {
    _seedAccountMetadata();
    final transport = _FakeTransport([
      AccountHttpResponse(200, jsonEncode({'devices': <dynamic>[]})),
      AccountHttpResponse(200, jsonEncode({'ok': true})),
    ]);
    final storage = _signedInStorage();
    final connection = _AccountModeConnection();
    addTearDown(connection.disconnect);

    await tester.pumpWidget(MaterialApp(
      theme: buildAppTheme(),
      home: SettingsPage(
        connection: connection,
        accountService: _service(transport, storage),
      ),
    ));
    await tester.pumpAndSettle();

    await tester.tap(find.text('退出登录'));
    await tester.pumpAndSettle();

    expect(transport.requests.last.url.path, '/v1/auth/logout');
    expect(storage.values, isEmpty);
    expect(find.text('Pi Go — 连接'), findsOneWidget);
  });
}
