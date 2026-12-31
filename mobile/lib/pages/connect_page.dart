/// Connect page: two ways in, one switcher.
///
/// * 账号登录 (default) — official email + password account: login / register /
///   email verification / forgot-reset password, then auto-connect over the
///   relay WebSocket with the account's long-lived `deviceToken`.
/// * 扫码 / 自建 — unchanged QR pairing plus manual relay URL / device id.
library;

import 'dart:async';

import 'package:flutter/material.dart';

import '../core/account_service.dart';
import '../core/app_theme.dart';
import '../core/device_label.dart';
import '../core/host_store.dart';
import '../core/keep_alive.dart';
import '../core/navigation.dart';
import '../core/remote_connection.dart';
import '../widgets/text_selection_menu.dart';
import '../widgets/ui_kit.dart';
import 'home_page.dart';
import 'scan_page.dart';

/// Factory signature for constructing [RemoteConnection] (overridable in tests).
typedef RemoteConnectionFactory = RemoteConnection Function({
  required String relayUrl,
  required String deviceId,
  required String deviceLabel,
  String? pairingToken,
  String? targetHostId,
});

RemoteConnection _defaultConnectionFactory({
  required String relayUrl,
  required String deviceId,
  required String deviceLabel,
  String? pairingToken,
  String? targetHostId,
}) =>
    RemoteConnection(
      relayUrl: relayUrl,
      deviceId: deviceId,
      deviceLabel: deviceLabel,
      pairingToken: pairingToken,
      targetHostId: targetHostId,
    );

/// Account-mode factory: relay URL + `hello.auth.deviceToken`, no pairing.
typedef AccountConnectionFactory = RemoteConnection Function({
  required String relayUrl,
  required String deviceId,
  required String deviceLabel,
  String? deviceToken,
});

RemoteConnection _defaultAccountConnectionFactory({
  required String relayUrl,
  required String deviceId,
  required String deviceLabel,
  String? deviceToken,
}) =>
    RemoteConnection(
      relayUrl: relayUrl,
      deviceId: deviceId,
      deviceLabel: deviceLabel,
      deviceToken: deviceToken,
    );

/// Which entry path the page is showing.
enum ConnectTab { account, qr }

/// Which account form the signed-out view is showing.
enum AccountFormMode { login, register, forgot }

class ConnectPage extends StatefulWidget {
  const ConnectPage({
    this.connectionFactory,
    this.accountConnectionFactory,
    this.accountService,
    this.autoConnectAccount = true,
    super.key,
  });

  final RemoteConnectionFactory? connectionFactory;
  final AccountConnectionFactory? accountConnectionFactory;

  /// Injectable account client (tests pass one with fake transport/storage).
  final AccountService? accountService;

  /// Reconnect straight into the PC when a stored account session exists.
  final bool autoConnectAccount;

  @override
  State<ConnectPage> createState() => _ConnectPageState();
}

class _ConnectPageState extends State<ConnectPage> {
  static const String _defaultRelayUrl = 'ws://10.0.2.2:8788/ws';

  late final AccountService _account = widget.accountService ?? AccountService();

  // -- QR / custom relay (unchanged behaviour) ------------------------------
  final _urlController = TextEditingController(text: _defaultRelayUrl);
  final _deviceController = TextEditingController();
  String? _pairingToken;
  String? _targetHostId;
  String? _savedHostName;
  bool _canQuickReconnect = false;
  bool _advancedExpanded = true;
  LinkState _state = LinkState.disconnected;
  String? _error;

  // -- official account -----------------------------------------------------
  final _emailController = TextEditingController();
  final _passwordController = TextEditingController();
  final _confirmController = TextEditingController();
  final _verifyTokenController = TextEditingController();
  final _resetTokenController = TextEditingController();
  final _serverUrlController = TextEditingController(text: defaultOfficialAccountUrl);
  bool _serverAdvancedExpanded = false;
  bool _accountBusy = false;
  AccountSession? _accountSession;
  ConnectTab _tab = ConnectTab.account;
  AccountFormMode _formMode = AccountFormMode.login;
  String? _accountError;
  String? _accountNotice;
  /// Set after register / `email_not_verified`: shows the verification card.
  String? _pendingVerifyEmail;
  bool _resetLinkRequested = false;

  @override
  void initState() {
    super.initState();
    unawaited(_loadInitialState());
  }

  Future<void> _loadInitialState() async {
    // Keystore-less platforms (widget tests) simply report "no session".
    final session = await _account.loadSession();
    final deviceId = await loadOrCreateDeviceId();
    final url = await loadLastRelayUrl();
    final preferredId = await loadPreferredHost();
    final hosts = await loadKnownHosts();
    final pairedIds = url == null ? const <String>{} : await loadPairedHostIds(deviceId, relayUrl: url);
    if (!mounted) return;
    String? hostName;
    if (preferredId != null) {
      for (final h in hosts) {
        if (h.id == preferredId) {
          hostName = h.displayName;
          break;
        }
      }
      hostName ??= preferredId;
    }
    final hasPairedHost = url != null &&
        (preferredId != null ? pairedIds.contains(preferredId) : pairedIds.isNotEmpty);
    setState(() {
      if (_deviceController.text.isEmpty) _deviceController.text = deviceId;
      if (url != null) {
        if (_urlController.text == _defaultRelayUrl) _urlController.text = url;
        _advancedExpanded = !hasPairedHost;
      }
      _canQuickReconnect = hasPairedHost;
      _savedHostName = hostName;
      _accountSession = session;
      if (session != null) {
        _serverUrlController.text = session.apiUrl;
        _emailController.text = session.email;
      }
      // 账号优先；只有"已扫码配对且没有账号会话"才默认落在扫码页签，
      // 老用户的快速重连入口保持在原来的位置。
      _tab = (session == null && hasPairedHost) ? ConnectTab.qr : ConnectTab.account;
    });
    if (session != null && widget.autoConnectAccount) {
      unawaited(_resumeAccount(session, auto: true));
    }
  }

  // -------------------------------------------------------------------------
  // QR / custom relay
  // -------------------------------------------------------------------------

  Future<void> _scanQr() async {
    FocusScope.of(context).unfocus();
    final scanned = await Navigator.of(context).push<RelayQrTarget>(
      MaterialPageRoute(builder: (_) => const ScanPage()),
    );
    if (!mounted || scanned == null || scanned.url.isEmpty) return;
    setState(() {
      _urlController.text = scanned.url;
      _pairingToken = scanned.pairingToken;
      _targetHostId = scanned.hostId;
      _error = null;
    });
    if (scanned.e2eePub != null && scanned.hostId != null) {
      await savePinnedHostPub(scanned.hostId!, scanned.e2eePub!, relayUrl: scanned.url);
    }
    await _connect();
  }

  Future<void> _connect() async {
    if (_state == LinkState.connecting) return;
    setState(() {
      _state = LinkState.connecting;
      _error = null;
    });
    final relayUrl = _urlController.text.trim();
    final deviceId = _deviceController.text.trim();
    final factory = widget.connectionFactory ?? _defaultConnectionFactory;
    final connection = factory(
      relayUrl: relayUrl,
      deviceId: deviceId,
      deviceLabel: await resolveDeviceLabel(),
      pairingToken: _pairingToken,
      targetHostId: _targetHostId,
    );
    try {
      final ready = await connection.connectAndWaitHandshake();
      if (!mounted) {
        connection.disconnect();
        return;
      }
      if (!ready) {
        final pairingRejected = connection.lastFailureWasPairingReject;
        final message = connection.describeLastFailure() ?? '连接超时或未响应，请检查 Relay 地址后重试';
        final rejectedHostId = connection.hostId ?? _targetHostId;
        connection.disconnect();
        if (pairingRejected && rejectedHostId != null && rejectedHostId.isNotEmpty) {
          await deleteDeviceSecret(deviceId, relayUrl: relayUrl, hostId: rejectedHostId);
          await deleteCachedSessions(rejectedHostId);
        }
        if (!mounted) return;
        setState(() {
          _state = LinkState.disconnected;
          _error = message;
          if (pairingRejected) {
            _pairingToken = null;
            _canQuickReconnect = false;
          }
        });
        return;
      }
      if (await keepAliveEnabled()) {
        await startKeepAlive();
      }
      if (!mounted) return;
      pushAsRoot(context, HomePage(connection: connection));
    } catch (err) {
      final message = connection.describeLastFailure() ??
          (err is StateError ? err.message.replaceFirst('Bad state: ', '') : err.toString());
      connection.disconnect();
      if (!mounted) return;
      setState(() {
        _state = LinkState.disconnected;
        _error = message;
      });
    }
  }

  // -------------------------------------------------------------------------
  // Official account
  // -------------------------------------------------------------------------

  String get _serverUrl {
    final text = _serverUrlController.text.trim();
    return text.isEmpty ? defaultOfficialAccountUrl : text;
  }

  void _clearAccountFeedback() {
    if (_accountError == null && _accountNotice == null) return;
    setState(() {
      _accountError = null;
      _accountNotice = null;
    });
  }

  /// Runs [action] with the busy flag + standard error mapping.
  Future<void> _runAccountAction(Future<void> Function() action) async {
    if (_accountBusy) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _accountBusy = true;
      _accountError = null;
      _accountNotice = null;
    });
    try {
      await action();
    } on AccountException catch (err) {
      if (!mounted) return;
      setState(() {
        _accountError = err.friendlyMessage;
        if (err.code == AccountErrorCodes.emailNotVerified) {
          _pendingVerifyEmail ??= _emailController.text.trim();
        }
      });
    } catch (err) {
      if (!mounted) return;
      setState(() => _accountError = '操作失败：$err');
    } finally {
      if (mounted) setState(() => _accountBusy = false);
    }
  }

  Future<void> _login() async {
    final email = _emailController.text.trim();
    final password = _passwordController.text;
    if (email.isEmpty || password.isEmpty) {
      setState(() => _accountError = '请输入邮箱与密码');
      return;
    }
    await _runAccountAction(() async {
      await _account.login(email: email, password: password, apiUrl: _serverUrl);
      final session = await _account.loadSession();
      if (session == null) {
        throw const AccountException('session_missing', '登录成功但未能保存登录状态，请重试');
      }
      if (!mounted) return;
      setState(() {
        _accountSession = session;
        _pendingVerifyEmail = null;
        _accountNotice = '已登录 ${session.email}';
      });
      _passwordController.clear();
      await _connectAccount(session);
    });
  }

  Future<void> _register() async {
    final email = _emailController.text.trim();
    final password = _passwordController.text;
    final confirm = _confirmController.text;
    if (email.isEmpty || password.isEmpty) {
      setState(() => _accountError = '请输入邮箱与密码');
      return;
    }
    if (password.length < 8) {
      setState(() => _accountError = '密码至少 8 位');
      return;
    }
    if (password != confirm) {
      setState(() => _accountError = '两次输入的密码不一致');
      return;
    }
    await _runAccountAction(() async {
      final user = await _account.register(email: email, password: password, apiUrl: _serverUrl);
      if (!mounted) return;
      setState(() {
        _pendingVerifyEmail = user.email;
        _formMode = AccountFormMode.login;
        _accountNotice = '注册成功：验证邮件已发送至 ${user.email}，完成验证后即可登录';
      });
    });
  }

  Future<void> _resendVerification() async {
    final email = _pendingVerifyEmail ?? _emailController.text.trim();
    if (email.isEmpty) {
      setState(() => _accountError = '请先填写邮箱');
      return;
    }
    await _runAccountAction(() async {
      await _account.resendVerification(email: email, apiUrl: _serverUrl);
      if (!mounted) return;
      setState(() => _accountNotice = '验证邮件已重新发送至 $email');
    });
  }

  Future<void> _submitVerificationToken() async {
    final token = _verifyTokenController.text.trim();
    if (token.isEmpty) {
      setState(() => _accountError = '请粘贴验证邮件中的 token（或直接点邮件里的链接）');
      return;
    }
    await _runAccountAction(() async {
      await _account.verifyEmail(token: token, apiUrl: _serverUrl);
      if (!mounted) return;
      setState(() {
        _pendingVerifyEmail = null;
        _verifyTokenController.clear();
        _accountNotice = '邮箱验证成功，请使用密码登录';
        _formMode = AccountFormMode.login;
      });
    });
  }

  Future<void> _forgotPassword() async {
    final email = _emailController.text.trim();
    if (email.isEmpty) {
      setState(() => _accountError = '请输入注册邮箱');
      return;
    }
    await _runAccountAction(() async {
      await _account.forgotPassword(email: email, apiUrl: _serverUrl);
      if (!mounted) return;
      setState(() {
        _resetLinkRequested = true;
        _accountNotice = '如果该邮箱已注册，重置邮件会立即发出';
      });
    });
  }

  Future<void> _resetPassword() async {
    final token = _resetTokenController.text.trim();
    final newPassword = _passwordController.text;
    if (token.isEmpty || newPassword.isEmpty) {
      setState(() => _accountError = '请填写邮件中的 token 与新密码');
      return;
    }
    if (newPassword.length < 8) {
      setState(() => _accountError = '密码至少 8 位');
      return;
    }
    await _runAccountAction(() async {
      await _account.resetPassword(token: token, newPassword: newPassword, apiUrl: _serverUrl);
      if (!mounted) return;
      setState(() {
        _resetLinkRequested = false;
        _resetTokenController.clear();
        _passwordController.clear();
        _formMode = AccountFormMode.login;
        _accountNotice = '密码已重置，请用新密码登录';
      });
    });
  }

  /// Connects an existing session's deviceToken and enters the workspace.
  Future<void> _connectAccount(AccountSession session) async {
    final token = session.deviceToken;
    if (token == null || token.isEmpty) {
      setState(() => _accountError = '登录凭证缺失，请重新登录');
      return;
    }
    final factory = widget.accountConnectionFactory ?? _defaultAccountConnectionFactory;
    final connection = factory(
      relayUrl: session.wsUrl,
      deviceId: await loadOrCreateDeviceId(),
      deviceLabel: await resolveDeviceLabel(),
      deviceToken: token,
    );
    connection.onAccountRevokedCallback = () => unawaited(_onAccountRevoked());
    setState(() => _state = LinkState.connecting);
    try {
      final ready = await connection.connectAndWaitHandshake();
      if (!mounted) {
        connection.disconnect();
        return;
      }
      if (!ready) {
        final revoked = connection.accountAuthRevoked;
        final message = connection.describeLastFailure() ??
            '连接超时或未响应，请检查网络后重试（账号服务器：${session.apiUrl}）';
        connection.disconnect();
        if (revoked) await _account.clearSession();
        if (!mounted) return;
        setState(() {
          _state = LinkState.disconnected;
          _accountError = message;
          if (revoked) _accountSession = null;
        });
        return;
      }
      if (await keepAliveEnabled()) {
        await startKeepAlive();
      }
      if (!mounted) return;
      pushAsRoot(context, HomePage(connection: connection));
    } catch (err) {
      final message = connection.describeLastFailure() ?? '连接失败：$err';
      connection.disconnect();
      if (!mounted) return;
      setState(() {
        _state = LinkState.disconnected;
        _accountError = message;
      });
    }
  }

  /// Entry button for an already signed-in account (and cold-start reconnect).
  Future<void> _resumeAccount(AccountSession session, {bool auto = false}) async {
    if (_accountBusy) return;
    setState(() {
      _accountBusy = true;
      _accountError = null;
      _accountNotice = null;
    });
    try {
      await _connectAccount(session);
    } finally {
      if (mounted) setState(() => _accountBusy = false);
    }
    if (auto && mounted && _accountError != null) {
      // 自动重连失败：留在账号页，用户可手动点「进入我的设备」或重新登录。
      setState(() => _tab = ConnectTab.account);
    }
  }

  Future<void> _signOut() async {
    await _runAccountAction(() async {
      await _account.logout(apiUrl: _accountSession?.apiUrl ?? _serverUrl);
      if (!mounted) return;
      setState(() {
        _accountSession = null;
        _accountNotice = '已退出登录';
        _formMode = AccountFormMode.login;
        _pendingVerifyEmail = null;
      });
    });
  }

  Future<void> _onAccountRevoked() async {
    await _account.clearSession();
    if (!mounted) return;
    setState(() {
      _accountSession = null;
      _state = LinkState.disconnected;
      _accountError = '登录状态已失效，请重新登录';
      _tab = ConnectTab.account;
    });
  }

  @override
  void dispose() {
    _urlController.dispose();
    _deviceController.dispose();
    _emailController.dispose();
    _passwordController.dispose();
    _confirmController.dispose();
    _verifyTokenController.dispose();
    _resetTokenController.dispose();
    _serverUrlController.dispose();
    super.dispose();
  }

  // -------------------------------------------------------------------------
  // Build
  // -------------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final connecting = _state == LinkState.connecting;
    return Scaffold(
      appBar: AppBar(title: const Text('Pi Go — 连接')),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
          children: [
            _headerCard(),
            const SizedBox(height: 12),
            _tabSwitcher(connecting),
            const SizedBox(height: 12),
            if (_tab == ConnectTab.account)
              ..._buildAccountTab(connecting)
            else
              ..._buildQrTab(connecting),
            const SizedBox(height: 16),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4),
              child: Text(
                _tab == ConnectTab.account
                    ? '同一账号下的手机与电脑会自动互相发现；会话内容始终端到端加密，账号服务器只负责身份与设备路由。'
                    : '配对成功后所有会话内容均在手机与电脑间端到端加密传输，中继服务器无法读取。首次连接请使用电脑端「设备配对」二维码。',
                style: const TextStyle(fontSize: 12, color: AppColors.textMuted, height: 1.5),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _headerCard() {
    return SurfaceCard(
      padding: const EdgeInsets.all(18),
      child: Row(
        children: [
          Image.asset(
            'assets/app_icon.png',
            width: 52,
            height: 52,
            fit: BoxFit.contain,
          ),
          const SizedBox(width: 14),
          const Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Text(
                      'Pi Go',
                      style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700, color: AppColors.textPrimary),
                    ),
                    SizedBox(width: 8),
                    StatusBadge(
                      label: '端到端加密',
                      foreground: AppColors.brandInk,
                      background: AppColors.brandSoft,
                    ),
                  ],
                ),
                SizedBox(height: 4),
                Text(
                  '远程管理电脑端 Pi Agent 会话与任务',
                  style: TextStyle(fontSize: 12.5, color: AppColors.textSecondary),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _tabSwitcher(bool connecting) {
    return SurfaceCard(
      padding: const EdgeInsets.all(4),
      child: Row(
        children: [
          Expanded(child: _tabButton('账号登录', ConnectTab.account, connecting)),
          const SizedBox(width: 4),
          Expanded(child: _tabButton('扫码 / 自建', ConnectTab.qr, connecting)),
        ],
      ),
    );
  }

  Widget _tabButton(String label, ConnectTab tab, bool connecting) {
    final selected = _tab == tab;
    return Material(
      color: selected ? AppColors.brandSoft : Colors.transparent,
      borderRadius: BorderRadius.circular(10),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: connecting || selected ? null : () => setState(() => _tab = tab),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 11),
          child: Text(
            label,
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 14,
              fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
              color: selected ? AppColors.brand : AppColors.textSecondary,
            ),
          ),
        ),
      ),
    );
  }

  // -- account tab ----------------------------------------------------------

  List<Widget> _buildAccountTab(bool connecting) {
    final session = _accountSession;
    return [
      SurfaceCard(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (session != null) ..._signedInSection(session) else ..._signedOutSection(connecting),
          ],
        ),
      ),
      const SizedBox(height: 12),
      _serverUrlCard(),
    ];
  }

  List<Widget> _signedInSection(AccountSession session) {
    return [
      Row(
        children: [
          Container(
            width: 38,
            height: 38,
            decoration: BoxDecoration(
              color: AppColors.brandSoft,
              borderRadius: BorderRadius.circular(10),
            ),
            child: const Icon(Icons.account_circle_rounded, size: 21, color: AppColors.brand),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  session.email,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 14.5,
                    fontWeight: FontWeight.w600,
                    color: AppColors.textPrimary,
                  ),
                ),
                const Text(
                  '官方账号已登录',
                  style: TextStyle(fontSize: 12, color: AppColors.textMuted),
                ),
              ],
            ),
          ),
        ],
      ),
      const SizedBox(height: 14),
      FilledButton.icon(
        onPressed: _accountBusy ? null : () => unawaited(_resumeAccount(session)),
        style: FilledButton.styleFrom(
          backgroundColor: AppColors.brand,
          minimumSize: const Size.fromHeight(48),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        ),
        icon: _accountBusy
            ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
            : const Icon(Icons.computer_rounded, size: 20),
        label: Text(
          _accountBusy ? '正在连接…' : '进入我的电脑',
          style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
        ),
      ),
      if (_accountError != null) ...[
        const SizedBox(height: 12),
        ErrorBanner(message: _accountError!),
      ],
      if (_accountNotice != null) ...[
        const SizedBox(height: 12),
        _noticeBanner(_accountNotice!),
      ],
      Align(
        alignment: Alignment.centerRight,
        child: TextButton(
          onPressed: _accountBusy ? null : _signOut,
          child: const Text('退出登录', style: TextStyle(fontSize: 13)),
        ),
      ),
    ];
  }

  List<Widget> _signedOutSection(bool connecting) {
    return [
      _formModeSelector(),
      const SizedBox(height: 14),
      _accountField(
        controller: _emailController,
        label: '邮箱',
        hint: 'you@example.com',
        keyboardType: TextInputType.emailAddress,
        enabled: !_accountBusy,
      ),
      const SizedBox(height: 10),
      if (_formMode != AccountFormMode.forgot || _resetLinkRequested)
        _accountField(
          controller: _passwordController,
          label: _formMode == AccountFormMode.forgot ? '新密码' : '密码',
          obscure: true,
          enabled: !_accountBusy,
        ),
      if (_formMode == AccountFormMode.forgot && _resetLinkRequested) ...[
        const SizedBox(height: 10),
        _accountField(
          controller: _resetTokenController,
          label: '重置 token（邮件中）',
          enabled: !_accountBusy,
        ),
      ],
      if (_formMode == AccountFormMode.register) ...[
        const SizedBox(height: 10),
        _accountField(
          controller: _confirmController,
          label: '确认密码',
          obscure: true,
          enabled: !_accountBusy,
        ),
      ],
      const SizedBox(height: 14),
      FilledButton.icon(
        onPressed: _accountBusy ? null : _primaryAccountAction(connecting),
        style: FilledButton.styleFrom(
          backgroundColor: AppColors.brand,
          minimumSize: const Size.fromHeight(48),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        ),
        icon: _accountBusy
            ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
            : Icon(_primaryAccountIcon, size: 19),
        label: Text(
          _accountBusy ? '处理中…' : _primaryAccountLabel,
          style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
        ),
      ),
      if (_formMode == AccountFormMode.forgot)
        Padding(
          padding: const EdgeInsets.only(top: 10),
          child: OutlinedButton.icon(
            onPressed: _accountBusy ? null : _forgotPassword,
            style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(44)),
            icon: const Icon(Icons.mail_outline_rounded, size: 18),
            label: const Text('发送重置邮件'),
          ),
        ),
      if (_pendingVerifyEmail != null) ...[
        const SizedBox(height: 12),
        _verificationCard(_pendingVerifyEmail!),
      ],
      if (_accountError != null) ...[
        const SizedBox(height: 12),
        ErrorBanner(message: _accountError!),
      ],
      if (_accountNotice != null) ...[
        const SizedBox(height: 12),
        _noticeBanner(_accountNotice!),
      ],
    ];
  }

  Widget _formModeSelector() {
    const labels = {
      AccountFormMode.login: '登录',
      AccountFormMode.register: '注册',
      AccountFormMode.forgot: '忘记密码',
    };
    return Row(
      children: [
        for (final mode in AccountFormMode.values) ...[
          if (mode != AccountFormMode.values.first) const SizedBox(width: 6),
          Expanded(
            child: OutlinedButton(
              onPressed: _accountBusy ? null : () => setState(() {
                _formMode = mode;
                _accountError = null;
                _accountNotice = null;
                if (mode != AccountFormMode.forgot) _resetLinkRequested = false;
              }),
              style: OutlinedButton.styleFrom(
                minimumSize: const Size.fromHeight(38),
                padding: EdgeInsets.zero,
                backgroundColor: _formMode == mode ? AppColors.brandSoft : null,
                side: BorderSide(
                  color: _formMode == mode ? AppColors.brand : AppColors.borderStrong,
                ),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
              ),
              child: Text(
                labels[mode]!,
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: _formMode == mode ? FontWeight.w700 : FontWeight.w500,
                  color: _formMode == mode ? AppColors.brand : AppColors.textSecondary,
                ),
              ),
            ),
          ),
        ],
      ],
    );
  }

  IconData get _primaryAccountIcon => switch (_formMode) {
        AccountFormMode.login => Icons.login_rounded,
        AccountFormMode.register => Icons.person_add_alt_1_rounded,
        AccountFormMode.forgot => Icons.lock_reset_rounded,
      };

  String get _primaryAccountLabel => switch (_formMode) {
        AccountFormMode.login => '登录并连接',
        AccountFormMode.register => '注册账号',
        AccountFormMode.forgot => '重置密码',
      };

  VoidCallback? _primaryAccountAction(bool connecting) {
    if (_state == LinkState.connecting) return null;
    switch (_formMode) {
      case AccountFormMode.login:
        return () => unawaited(_login());
      case AccountFormMode.register:
        return () => unawaited(_register());
      case AccountFormMode.forgot:
        if (!_resetLinkRequested) return () => unawaited(_forgotPassword());
        return () => unawaited(_resetPassword());
    }
  }

  Widget _verificationCard(String email) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: AppColors.brandSoft,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: AppColors.borderStrong),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Padding(
                padding: EdgeInsets.only(top: 1),
                child: Icon(Icons.mark_email_unread_rounded, size: 16, color: AppColors.brand),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  '验证邮件已发送至 $email：必须完成邮箱验证后才能登录（也可直接点邮件里的链接）。',
                  style: const TextStyle(fontSize: 12.5, color: AppColors.textSecondary, height: 1.45),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: _accountField(
                  controller: _verifyTokenController,
                  label: '验证 token（可选）',
                  enabled: !_accountBusy,
                ),
              ),
              const SizedBox(width: 8),
              FilledButton.tonal(
                onPressed: _accountBusy ? null : () => unawaited(_submitVerificationToken()),
                child: const Text('验证'),
              ),
            ],
          ),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton(
              onPressed: _accountBusy ? null : () => unawaited(_resendVerification()),
              child: const Text('重新发送验证邮件', style: TextStyle(fontSize: 12.5)),
            ),
          ),
        ],
      ),
    );
  }

  Widget _noticeBanner(String message) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: AppColors.successBg,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: AppColors.success.withValues(alpha: 0.35)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Padding(
            padding: EdgeInsets.only(top: 1),
            child: Icon(Icons.check_circle_outline_rounded, size: 16, color: AppColors.success),
          ),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              message,
              style: const TextStyle(fontSize: 12.5, color: AppColors.textPrimary, height: 1.45),
            ),
          ),
        ],
      ),
    );
  }

  Widget _accountField({
    required TextEditingController controller,
    required String label,
    String? hint,
    bool obscure = false,
    bool enabled = true,
    TextInputType? keyboardType,
  }) {
    return TextField(
      controller: controller,
      obscureText: obscure,
      enabled: enabled,
      keyboardType: keyboardType,
      contextMenuBuilder: buildChineseTextSelectionMenu,
      onChanged: (_) => _clearAccountFeedback(),
      decoration: InputDecoration(
        labelText: label,
        hintText: hint,
        filled: true,
        fillColor: AppColors.surfaceSubtle,
        border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
      ),
    );
  }

  Widget _serverUrlCard() {
    return SurfaceCard(
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            onTap: () => setState(() => _serverAdvancedExpanded = !_serverAdvancedExpanded),
            borderRadius: BorderRadius.circular(14),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13),
              child: Row(
                children: [
                  const Icon(Icons.dns_rounded, size: 18, color: AppColors.textSecondary),
                  const SizedBox(width: 8),
                  const Text(
                    '高级：账号服务器地址',
                    style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppColors.textPrimary),
                  ),
                  const Spacer(),
                  AnimatedRotation(
                    turns: _serverAdvancedExpanded ? 0 : -0.25,
                    duration: const Duration(milliseconds: 140),
                    child: const Icon(Icons.expand_more, size: 20, color: AppColors.textMuted),
                  ),
                ],
              ),
            ),
          ),
          if (_serverAdvancedExpanded)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const Divider(height: 1),
                  const SizedBox(height: 14),
                  _accountField(
                    controller: _serverUrlController,
                    label: '服务器地址',
                    hint: defaultOfficialAccountUrl,
                    enabled: !_accountBusy,
                  ),
                  const SizedBox(height: 8),
                  Text(
                    '默认 $defaultOfficialAccountUrl；连接地址自动换算为 ${toWsUrl(_serverUrl)}',
                    style: const TextStyle(fontSize: 11.5, color: AppColors.textMuted, height: 1.4),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  // -- QR tab ---------------------------------------------------------------

  List<Widget> _buildQrTab(bool connecting) {
    final relaySummary = relayScope(_urlController.text.trim());
    return [
      SurfaceCard(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            FilledButton.icon(
              onPressed: connecting ? null : _scanQr,
              style: FilledButton.styleFrom(
                backgroundColor: AppColors.brand,
                minimumSize: const Size.fromHeight(48),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              icon: const Icon(Icons.qr_code_scanner_rounded, size: 20),
              label: const Text('扫描电脑屏幕上的二维码', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
            ),
            if (_canQuickReconnect) ...[
              const SizedBox(height: 10),
              OutlinedButton.icon(
                onPressed: connecting ? null : _connect,
                style: OutlinedButton.styleFrom(
                  minimumSize: const Size.fromHeight(46),
                  side: const BorderSide(color: AppColors.borderStrong),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                ),
                icon: connecting
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.bolt_rounded, size: 19, color: AppColors.brand),
                label: Text(
                  connecting
                      ? '正在校验配对…'
                      : _savedHostName != null
                          ? '快速重连 $_savedHostName（$relaySummary）'
                          : '快速连接（$relaySummary）',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                ),
              ),
            ],
            if (_error != null) ...[
              const SizedBox(height: 12),
              ErrorBanner(message: _error!),
            ],
          ],
        ),
      ),
      const SizedBox(height: 12),
      SurfaceCard(
        padding: EdgeInsets.zero,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            InkWell(
              onTap: () => setState(() => _advancedExpanded = !_advancedExpanded),
              borderRadius: BorderRadius.circular(14),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13),
                child: Row(
                  children: [
                    const Icon(Icons.tune_rounded, size: 18, color: AppColors.textSecondary),
                    const SizedBox(width: 8),
                    const Text(
                      '手动配置与设备标识',
                      style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppColors.textPrimary),
                    ),
                    const Spacer(),
                    AnimatedRotation(
                      turns: _advancedExpanded ? 0 : -0.25,
                      duration: const Duration(milliseconds: 140),
                      child: const Icon(Icons.expand_more, size: 20, color: AppColors.textMuted),
                    ),
                  ],
                ),
              ),
            ),
            if (_advancedExpanded)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const Divider(height: 1),
                    const SizedBox(height: 14),
                    TextField(
                      controller: _urlController,
                      contextMenuBuilder: buildChineseTextSelectionMenu,
                      decoration: InputDecoration(
                        labelText: 'Relay 地址',
                        hintText: 'ws://192.168.x.x:8788/ws',
                        filled: true,
                        fillColor: AppColors.surfaceSubtle,
                        border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
                        suffixIcon: IconButton(
                          tooltip: '扫描电脑二维码',
                          onPressed: _scanQr,
                          icon: const Icon(Icons.qr_code_scanner),
                        ),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _deviceController,
                      contextMenuBuilder: buildChineseTextSelectionMenu,
                      decoration: InputDecoration(
                        labelText: '设备标识',
                        filled: true,
                        fillColor: AppColors.surfaceSubtle,
                        border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
                      ),
                    ),
                    const SizedBox(height: 14),
                    FilledButton.tonal(
                      onPressed: connecting ? null : _connect,
                      style: FilledButton.styleFrom(
                        minimumSize: const Size.fromHeight(44),
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                      ),
                      child: Text(connecting ? '连接中…' : '使用当前配置连接'),
                    ),
                  ],
                ),
              ),
          ],
        ),
      ),
    ];
  }
}
