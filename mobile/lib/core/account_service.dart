/// Official account client (`docs/official-account-contract.md`).
///
/// Email + password identity, device registration, same-account host
/// discovery, and the long-lived `deviceToken` used by the relay `hello`
/// handshake. Everything network- and plugin-facing sits behind two small
/// interfaces ([HttpTransport] / [TokenStorage]) so unit tests can exercise
/// the whole flow without sockets or platform channels.
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'device_label.dart';
import 'host_store.dart';

/// Public entry of the official account service (relay auth + `/v1/devices`).
const String defaultOfficialAccountUrl = 'https://relay.infocloud.top';

/// `remoteControl.mode` of an account-linked install.
const String accountModeOfficial = 'official';

/// Derives the WebSocket endpoint from the HTTP API base URL.
///
/// Contract: `http://` -> `ws://`, `https://` -> `wss://`, strip trailing `/`,
/// append `/ws`. An already-suffixed URL is returned as-is so that a user who
/// pasted the ws URL into the "server address" field still works.
String toWsUrl(String apiUrl) {
  var base = apiUrl.trim();
  if (base.isEmpty) return '';
  if (base.startsWith('https://')) {
    base = 'wss://${base.substring('https://'.length)}';
  } else if (base.startsWith('http://')) {
    base = 'ws://${base.substring('http://'.length)}';
  }
  if (base.endsWith('/ws')) {
    base = base.substring(0, base.length - '/ws'.length);
  }
  while (base.endsWith('/')) {
    base = base.substring(0, base.length - 1);
  }
  return '$base/ws';
}

/// Error codes defined by the contract's `{ error: { code, message } }` body.
class AccountErrorCodes {
  const AccountErrorCodes._();

  static const String emailNotVerified = 'email_not_verified';
  static const String invalidCredentials = 'invalid_credentials';
  static const String emailExists = 'email_exists';
  static const String deviceLimitReached = 'device_limit_reached';
  static const String invalidToken = 'invalid_token';
  static const String rateLimited = 'rate_limited';
  static const String invalidRefreshToken = 'invalid_refresh_token';
  static const String invalidInput = 'invalid_input';
  static const String deviceIdConflict = 'device_id_conflict';
  static const String deviceNotFound = 'device_not_found';
  static const String mailerUnavailable = 'mailer_unavailable';
  static const String notSignedIn = 'not_signed_in';
}

/// User-facing Chinese copy for the codes clients are expected to handle.
/// Anything unmapped falls back to the server's own message.
String accountErrorMessage(String? code, [String? serverMessage]) {
  switch (code) {
    case AccountErrorCodes.emailNotVerified:
      return '邮箱尚未验证：请查收验证邮件，完成验证后再登录';
    case AccountErrorCodes.invalidCredentials:
      return '邮箱或密码不正确';
    case AccountErrorCodes.emailExists:
      return '该邮箱已注册，请直接登录';
    case AccountErrorCodes.deviceLimitReached:
      return '该账号登录的设备数量已达上限，请先在其它设备退出登录后重试';
    case AccountErrorCodes.invalidToken:
      return '验证链接无效或已过期，请重新发送验证邮件';
    case AccountErrorCodes.rateLimited:
      return '操作过于频繁，请稍后再试';
    case AccountErrorCodes.invalidRefreshToken:
      return '登录状态已过期，请重新登录';
    case AccountErrorCodes.invalidInput:
      return serverMessage?.trim().isNotEmpty == true ? serverMessage! : '输入内容不合法，请检查后重试';
    case AccountErrorCodes.deviceIdConflict:
      return '本机设备标识已被其它账号绑定，请清除应用数据后重试';
    case AccountErrorCodes.deviceNotFound:
      return '该设备已被移除';
    case AccountErrorCodes.mailerUnavailable:
      return '邮件服务暂时不可用，请稍后重试';
    case AccountErrorCodes.notSignedIn:
      return '请先登录账号';
    default:
      final text = serverMessage?.trim() ?? '';
      return text.isEmpty ? '请求失败，请稍后重试' : text;
  }
}

/// One failed account call: `code` is stable, `message` is what we show.
class AccountException implements Exception {
  final String code;
  final String message;
  final int? statusCode;

  const AccountException(this.code, this.message, {this.statusCode});

  /// Localized copy derived from [code] (keeps the server text as fallback).
  String get friendlyMessage => accountErrorMessage(code, message);

  @override
  String toString() => message;
}

// ---------------------------------------------------------------------------
// Wire DTOs
// ---------------------------------------------------------------------------

/// `AccountUserDTO`.
class AccountUser {
  final String id;
  final String email;
  final bool emailVerified;
  final int createdAt;

  const AccountUser({
    required this.id,
    required this.email,
    required this.emailVerified,
    required this.createdAt,
  });

  static AccountUser? tryParse(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id'];
    final email = raw['email'];
    if (id is! String || email is! String) return null;
    return AccountUser(
      id: id,
      email: email,
      emailVerified: raw['emailVerified'] == true,
      createdAt: (raw['createdAt'] as num?)?.toInt() ?? 0,
    );
  }
}

/// `AccountDeviceDTO` — one registered phone/PC of the account.
class AccountDevice {
  final String deviceId;
  final String role; // host | device
  final String? label;
  final String? e2eePublicKey;
  final bool online;
  final int? lastSeenAt;
  final int createdAt;
  final bool isCurrentDevice;

  const AccountDevice({
    required this.deviceId,
    required this.role,
    this.label,
    this.e2eePublicKey,
    this.online = false,
    this.lastSeenAt,
    this.createdAt = 0,
    this.isCurrentDevice = false,
  });

  bool get isHost => role == 'host';

  String get displayName => (label != null && label!.trim().isNotEmpty) ? label! : deviceId;

  factory AccountDevice.fromJson(Map<String, dynamic> json) => AccountDevice(
        deviceId: json['deviceId'] as String? ?? '',
        role: json['role'] as String? ?? 'device',
        label: json['label'] as String?,
        e2eePublicKey: json['e2eePublicKey'] as String?,
        online: json['online'] == true,
        lastSeenAt: (json['lastSeenAt'] as num?)?.toInt(),
        createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
        isCurrentDevice: json['isCurrentDevice'] == true,
      );

  Map<String, dynamic> toJson() => {
        'deviceId': deviceId,
        'role': role,
        if (label != null) 'label': label,
        if (e2eePublicKey != null) 'e2eePublicKey': e2eePublicKey,
        'online': online,
        if (lastSeenAt != null) 'lastSeenAt': lastSeenAt,
        'createdAt': createdAt,
        if (isCurrentDevice) 'isCurrentDevice': true,
      };
}

/// Locally cached account identity: enough to reconnect without a password.
class AccountSession {
  final String email;
  final String userId;
  final String apiUrl;

  /// Long-lived relay credential for `hello.auth.deviceToken`.
  final String? deviceToken;

  const AccountSession({
    required this.email,
    required this.userId,
    required this.apiUrl,
    this.deviceToken,
  });

  /// `wss://…/ws` endpoint the relay uses for this account's API base.
  String get wsUrl => toWsUrl(apiUrl);
}

/// Result of a successful login.
class AccountLoginResult {
  final AccountUser user;
  final List<AccountDevice> devices;
  final int? accessTokenExpiresAt;

  const AccountLoginResult({
    required this.user,
    this.devices = const [],
    this.accessTokenExpiresAt,
  });
}

// ---------------------------------------------------------------------------
// Injectable transport + token storage
// ---------------------------------------------------------------------------

/// Minimal HTTP request description (no dart:io types leak to callers).
class AccountHttpRequest {
  final String method;
  final Uri url;
  final Map<String, String> headers;
  final String? body;

  const AccountHttpRequest({
    required this.method,
    required this.url,
    this.headers = const {},
    this.body,
  });
}

/// Minimal HTTP response description.
class AccountHttpResponse {
  final int statusCode;
  final String body;

  const AccountHttpResponse(this.statusCode, this.body);

  bool get isSuccess => statusCode >= 200 && statusCode < 300;

  Map<String, dynamic>? get json {
    final text = body.trim();
    if (text.isEmpty) return null;
    try {
      final decoded = jsonDecode(text);
      if (decoded is Map) return Map<String, dynamic>.from(decoded);
      return null;
    } catch (_) {
      return null;
    }
  }
}

/// Send one HTTP request. Implementations must not throw on non-2xx status.
abstract class HttpTransport {
  Future<AccountHttpResponse> send(AccountHttpRequest request);
}

/// `dart:io` implementation — the contract's endpoints are plain JSON HTTPS,
/// so a dependency on `package:http` would buy nothing.
class IoHttpTransport implements HttpTransport {
  const IoHttpTransport({this.timeout = const Duration(seconds: 20)});

  final Duration timeout;

  @override
  Future<AccountHttpResponse> send(AccountHttpRequest request) async {
    final client = HttpClient()..connectionTimeout = timeout;
    try {
      final req = await client.openUrl(request.method, request.url).timeout(timeout);
      request.headers.forEach((key, value) => req.headers.set(key, value));
      final body = request.body;
      if (body != null) {
        final bytes = utf8.encode(body);
        req.headers.contentType = ContentType('application', 'json', charset: 'utf-8');
        req.contentLength = bytes.length;
        req.add(bytes);
      }
      final res = await req.close().timeout(timeout);
      final text = await res.transform(utf8.decoder).join().timeout(timeout);
      return AccountHttpResponse(res.statusCode, text);
    } finally {
      client.close(force: true);
    }
  }
}

/// Key/value store for the three secrets (access / refresh / device token).
abstract class TokenStorage {
  Future<String?> read(String key);
  Future<void> write(String key, String? value);
  Future<void> delete(String key);
}

/// Keystore-backed storage (Android Keystore via `flutter_secure_storage`).
class SecureTokenStorage implements TokenStorage {
  const SecureTokenStorage([this._storage = const FlutterSecureStorage()]);

  final FlutterSecureStorage _storage;

  @override
  Future<String?> read(String key) => _storage.read(key: key);

  @override
  Future<void> write(String key, String? value) async {
    if (value == null || value.isEmpty) {
      await _storage.delete(key: key);
      return;
    }
    await _storage.write(key: key, value: value);
  }

  @override
  Future<void> delete(String key) => _storage.delete(key: key);
}

/// In-memory storage: unit tests, and a safe fallback if the platform store
/// is unavailable so the user is never locked out of a fresh sign-in.
class MemoryTokenStorage implements TokenStorage {
  MemoryTokenStorage([Map<String, String>? seed]) : _values = {...?seed};

  final Map<String, String> _values;

  Map<String, String> get values => Map.unmodifiable(_values);

  @override
  Future<String?> read(String key) async => _values[key];

  @override
  Future<void> write(String key, String? value) async {
    if (value == null || value.isEmpty) {
      _values.remove(key);
    } else {
      _values[key] = value;
    }
  }

  @override
  Future<void> delete(String key) async => _values.remove(key);
}

const String _kAccessToken = 'account.accessToken';
const String _kRefreshToken = 'account.refreshToken';
const String _kDeviceToken = 'account.deviceToken';

const String _kAccountEmail = 'account.email';
const String _kAccountApiUrl = 'account.apiUrl';
const String _kAccountUserId = 'account.userId';
const String _kAccountMode = 'account.mode';

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/// Full `/v1/auth/*` + `/v1/devices/*` client of the official account service.
class AccountService {
  AccountService({
    HttpTransport? transport,
    TokenStorage? tokenStorage,
    Future<String> Function()? deviceIdProvider,
    Future<String> Function()? deviceLabelProvider,
  })  : _transport = transport ?? const IoHttpTransport(),
        _tokenStorage = tokenStorage ?? const SecureTokenStorage(),
        _deviceIdProvider = deviceIdProvider ?? loadOrCreateDeviceId,
        _deviceLabelProvider = deviceLabelProvider ?? resolveDeviceLabel;

  final HttpTransport _transport;
  final TokenStorage _tokenStorage;

  /// Persistent per-install device id (same value the QR flow stores).
  final Future<String> Function() _deviceIdProvider;

  /// Human label for the account device list (`设备名 · Android 版本`).
  final Future<String> Function() _deviceLabelProvider;

  TokenStorage get tokenStorage => _tokenStorage;

  // -- configuration -------------------------------------------------------

  String _normalizeApiUrl(String? apiUrl) {
    var value = (apiUrl ?? '').trim();
    if (value.isEmpty) value = defaultOfficialAccountUrl;
    while (value.endsWith('/')) {
      value = value.substring(0, value.length - 1);
    }
    return value;
  }

  /// API base URL currently in use (stored override, else the official one).
  Future<String> resolveApiUrl([String? apiUrl]) async {
    if (apiUrl != null && apiUrl.trim().isNotEmpty) return _normalizeApiUrl(apiUrl);
    final prefs = await SharedPreferences.getInstance();
    return _normalizeApiUrl(prefs.getString(_kAccountApiUrl));
  }

  // -- session persistence -------------------------------------------------

  /// Cached session when metadata + at least one long-lived token exist.
  /// Never throws: a missing platform keystore simply means "not signed in".
  Future<AccountSession?> loadSession() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final email = prefs.getString(_kAccountEmail) ?? '';
      final mode = prefs.getString(_kAccountMode) ?? '';
      if (email.isEmpty || mode != accountModeOfficial) return null;
      final deviceToken = await _tokenStorage.read(_kDeviceToken);
      final refreshToken = await _tokenStorage.read(_kRefreshToken);
      final hasDevice = deviceToken != null && deviceToken.isNotEmpty;
      final hasRefresh = refreshToken != null && refreshToken.isNotEmpty;
      if (!hasDevice && !hasRefresh) return null;
      return AccountSession(
        email: email,
        userId: prefs.getString(_kAccountUserId) ?? '',
        apiUrl: _normalizeApiUrl(prefs.getString(_kAccountApiUrl)),
        deviceToken: hasDevice ? deviceToken : null,
      );
    } catch (_) {
      return null;
    }
  }

  /// Cached email without touching the keystore (settings card header).
  Future<String?> loadCachedEmail() async {
    final prefs = await SharedPreferences.getInstance();
    final email = prefs.getString(_kAccountEmail);
    return (email == null || email.isEmpty) ? null : email;
  }

  Future<String?> readAccessToken() => _tokenStorage.read(_kAccessToken);

  Future<String?> readDeviceToken() => _tokenStorage.read(_kDeviceToken);

  /// Drops every local trace of the account (tokens + cached metadata).
  Future<void> clearSession() async {
    for (final key in const [_kAccessToken, _kRefreshToken, _kDeviceToken]) {
      try {
        await _tokenStorage.delete(key);
      } catch (_) {
        // keystore unavailable: nothing to clear
      }
    }
    final prefs = await SharedPreferences.getInstance();
    for (final key in const [_kAccountEmail, _kAccountApiUrl, _kAccountUserId, _kAccountMode]) {
      await prefs.remove(key);
    }
  }

  Future<void> _persistTokens({String? accessToken, String? refreshToken, String? deviceToken}) async {
    if (accessToken != null && accessToken.isNotEmpty) {
      await _tokenStorage.write(_kAccessToken, accessToken);
    }
    if (refreshToken != null && refreshToken.isNotEmpty) {
      await _tokenStorage.write(_kRefreshToken, refreshToken);
    }
    if (deviceToken != null && deviceToken.isNotEmpty) {
      await _tokenStorage.write(_kDeviceToken, deviceToken);
    }
  }

  Future<void> _persistMetadata({
    required String email,
    required String apiUrl,
    String? userId,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kAccountMode, accountModeOfficial);
    await prefs.setString(_kAccountEmail, email.trim().toLowerCase());
    await prefs.setString(_kAccountApiUrl, _normalizeApiUrl(apiUrl));
    if (userId != null && userId.isNotEmpty) {
      await prefs.setString(_kAccountUserId, userId);
    }
  }

  // -- low level -----------------------------------------------------------

  Future<AccountHttpResponse> _send(
    String method,
    String baseUrl,
    String path, {
    Object? body,
    String? bearer,
  }) {
    return _transport.send(AccountHttpRequest(
      method: method,
      url: Uri.parse('$baseUrl$path'),
      headers: {
        'accept': 'application/json',
        if (body != null) 'content-type': 'application/json; charset=utf-8',
        if (bearer != null && bearer.isNotEmpty) 'authorization': 'Bearer $bearer',
      },
      body: body == null ? null : jsonEncode(body),
    ));
  }

  Map<String, dynamic> _decodeOrThrow(AccountHttpResponse response) {
    final json = response.json;
    if (response.isSuccess) return json ?? <String, dynamic>{};
    final rawError = json?['error'];
    final code = rawError is Map ? rawError['code'] as String? : null;
    final message = rawError is Map ? rawError['message'] as String? : null;
    throw AccountException(
      code ?? 'http_${response.statusCode}',
      message ?? '请求失败（HTTP ${response.statusCode}）',
      statusCode: response.statusCode,
    );
  }

  static List<AccountDevice> _parseDevices(Object? raw) => [
        for (final item in (raw is List ? raw : const []))
          if (item is Map) AccountDevice.fromJson(Map<String, dynamic>.from(item)),
      ];

  // -- /v1/auth ------------------------------------------------------------

  /// `POST /v1/auth/register` — creates an unverified account and mails a link.
  Future<AccountUser> register({
    required String email,
    required String password,
    String? apiUrl,
  }) async {
    final base = await resolveApiUrl(apiUrl);
    final response = await _send('POST', base, '/v1/auth/register', body: {
      'email': email.trim().toLowerCase(),
      'password': password,
    });
    final data = _decodeOrThrow(response);
    final user = AccountUser.tryParse(data['user']);
    if (user != null) {
      // Remember the address/api so the verification step can resend without
      // retyping; tokens only arrive with a successful login.
      await _persistMetadata(email: user.email, apiUrl: base, userId: user.id);
    }
    return user ??
        AccountUser(
          id: '',
          email: email.trim().toLowerCase(),
          emailVerified: false,
          createdAt: 0,
        );
  }

  /// `POST /v1/auth/verify-email`.
  Future<void> verifyEmail({required String token, String? apiUrl}) async {
    final base = await resolveApiUrl(apiUrl);
    final response = await _send('POST', base, '/v1/auth/verify-email', body: {
      'token': token.trim(),
    });
    _decodeOrThrow(response);
  }

  /// `POST /v1/auth/resend-verification` (always 200 unless rate limited).
  Future<void> resendVerification({required String email, String? apiUrl}) async {
    final base = await resolveApiUrl(apiUrl);
    final response = await _send('POST', base, '/v1/auth/resend-verification', body: {
      'email': email.trim().toLowerCase(),
    });
    _decodeOrThrow(response);
  }

  /// `POST /v1/auth/login` — registers this phone as `role: "device"` and
  /// stores access/refresh/device tokens.
  Future<AccountLoginResult> login({
    required String email,
    required String password,
    String? apiUrl,
  }) async {
    final base = await resolveApiUrl(apiUrl);
    final deviceId = await _deviceIdProvider();
    final label = await _deviceLabelProvider();
    final response = await _send('POST', base, '/v1/auth/login', body: {
      'email': email.trim().toLowerCase(),
      'password': password,
      'deviceId': deviceId,
      'role': 'device',
      'label': label,
    });
    final data = _decodeOrThrow(response);
    final user = AccountUser.tryParse(data['user']) ??
        AccountUser(
          id: '',
          email: email.trim().toLowerCase(),
          emailVerified: true,
          createdAt: 0,
        );
    await _persistTokens(
      accessToken: data['accessToken'] as String?,
      refreshToken: data['refreshToken'] as String?,
      deviceToken: data['deviceToken'] as String?,
    );
    await _persistMetadata(email: user.email, apiUrl: base, userId: user.id);
    return AccountLoginResult(
      user: user,
      devices: _parseDevices(data['devices']),
      accessTokenExpiresAt: (data['accessTokenExpiresAt'] as num?)?.toInt(),
    );
  }

  /// `POST /v1/auth/refresh` — rotates both tokens.
  ///
  /// Returns null (instead of throwing) when [throwOnError] is false, which is
  /// what the transparent 401 retry uses to fall back to a local sign-out.
  Future<String?> refreshAccessToken({String? apiUrl, bool throwOnError = true}) async {
    final base = await resolveApiUrl(apiUrl);
    final refreshToken = await _tokenStorage.read(_kRefreshToken);
    if (refreshToken == null || refreshToken.isEmpty) {
      if (throwOnError) {
        throw AccountException(
          AccountErrorCodes.notSignedIn,
          accountErrorMessage(AccountErrorCodes.notSignedIn),
        );
      }
      return null;
    }
    final response = await _send('POST', base, '/v1/auth/refresh', body: {
      'refreshToken': refreshToken,
    });
    if (response.statusCode == 401) {
      await clearSession();
      if (throwOnError) {
        throw AccountException(
          AccountErrorCodes.invalidRefreshToken,
          accountErrorMessage(AccountErrorCodes.invalidRefreshToken),
          statusCode: 401,
        );
      }
      return null;
    }
    final data = _decodeOrThrow(response);
    final accessToken = data['accessToken'] as String?;
    await _persistTokens(
      accessToken: accessToken,
      refreshToken: data['refreshToken'] as String? ?? refreshToken,
    );
    final user = AccountUser.tryParse(data['user']);
    if (user != null) {
      await _persistMetadata(email: user.email, apiUrl: base, userId: user.id);
    }
    return accessToken;
  }

  /// Authenticated call with one transparent refresh on `401`.
  Future<Map<String, dynamic>> _authedRequest(
    String method,
    String path, {
    Object? body,
    String? apiUrl,
    bool retried = false,
  }) async {
    final base = await resolveApiUrl(apiUrl);
    final accessToken = await _tokenStorage.read(_kAccessToken);
    if (accessToken == null || accessToken.isEmpty) {
      throw AccountException(
        AccountErrorCodes.notSignedIn,
        accountErrorMessage(AccountErrorCodes.notSignedIn),
      );
    }
    final response = await _send(method, base, path, body: body, bearer: accessToken);
    if (response.statusCode == 401 && !retried) {
      final refreshed = await refreshAccessToken(apiUrl: base, throwOnError: false);
      if (refreshed != null && refreshed.isNotEmpty) {
        return _authedRequest(method, path, body: body, apiUrl: base, retried: true);
      }
      // 刷新失败 = 会话彻底过期（服务端撤销了设备或 refresh token）：
      // 统一报 invalid_refresh_token，由 UI 送回登录页。
      throw AccountException(
        AccountErrorCodes.invalidRefreshToken,
        accountErrorMessage(AccountErrorCodes.invalidRefreshToken),
        statusCode: 401,
      );
    }
    return _decodeOrThrow(response);
  }

  /// `POST /v1/auth/logout` — revoke this device server-side, then forget it.
  Future<void> logout({String? apiUrl}) async {
    final base = await resolveApiUrl(apiUrl);
    final accessToken = await _tokenStorage.read(_kAccessToken);
    final refreshToken = await _tokenStorage.read(_kRefreshToken);
    if ((accessToken != null && accessToken.isNotEmpty) ||
        (refreshToken != null && refreshToken.isNotEmpty)) {
      try {
        await _send(
          'POST',
          base,
          '/v1/auth/logout',
          body: refreshToken == null || refreshToken.isEmpty ? null : {'refreshToken': refreshToken},
          bearer: accessToken,
        );
      } catch (_) {
        // Offline sign-out still clears local state: the token expires anyway.
      }
    }
    await clearSession();
  }

  /// `POST /v1/auth/password/forgot` (always 200, anti-enumeration).
  Future<void> forgotPassword({required String email, String? apiUrl}) async {
    final base = await resolveApiUrl(apiUrl);
    final response = await _send('POST', base, '/v1/auth/password/forgot', body: {
      'email': email.trim().toLowerCase(),
    });
    _decodeOrThrow(response);
  }

  /// `POST /v1/auth/password/reset` — the relay also revokes every device, so
  /// a successful reset always ends with a local sign-out.
  Future<void> resetPassword({
    required String token,
    required String newPassword,
    String? apiUrl,
  }) async {
    final base = await resolveApiUrl(apiUrl);
    final response = await _send('POST', base, '/v1/auth/password/reset', body: {
      'token': token.trim(),
      'newPassword': newPassword,
    });
    _decodeOrThrow(response);
    await clearSession();
  }

  // -- /v1/devices ---------------------------------------------------------

  /// `GET /v1/devices` — non-revoked devices with live `online` flags.
  Future<List<AccountDevice>> listDevices({String? apiUrl}) async {
    final data = await _authedRequest('GET', '/v1/devices', apiUrl: apiUrl);
    return _parseDevices(data['devices']);
  }

  /// `DELETE /v1/devices/:deviceId` — revokes the device and its sessions.
  Future<void> removeDevice(String deviceId, {String? apiUrl}) async {
    if (deviceId.trim().isEmpty) {
      throw const AccountException(AccountErrorCodes.deviceNotFound, '该设备已被移除', statusCode: 404);
    }
    await _authedRequest(
      'DELETE',
      '/v1/devices/${Uri.encodeComponent(deviceId.trim())}',
      apiUrl: apiUrl,
    );
  }

  /// `DELETE /v1/account` — password-confirmed, irreversible.
  Future<void> deleteAccount({required String password, String? apiUrl}) async {
    final base = await resolveApiUrl(apiUrl);
    await _authedRequest('DELETE', '/v1/account', body: {'password': password}, apiUrl: base);
    await clearSession();
  }
}
