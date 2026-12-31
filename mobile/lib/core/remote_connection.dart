/// Remote connection: outbound WebSocket to the Relay, hello handshake,
/// request/response correlation, subscription bookkeeping. Routed payloads
/// are E2EE-sealed whenever the relay reports cipherRequired (hello/auth
/// stays plaintext by design — it carries no session content).
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:meta/meta.dart';
import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import '../protocol/wire.dart';
import 'account_service.dart';
import 'e2ee.dart';
import 'host_store.dart';

enum LinkState { disconnected, connecting, ready }

class RemoteSessionEvent {
  final String topic;
  final String key;
  final Object? data;
  RemoteSessionEvent(this.topic, this.key, this.data);
}

/// A request the PC answered with an error.
///
/// [code] is the contract's error code (`STALE_CURSOR`, `NOT_FOUND`,
/// `BAD_REQUEST`, …). Callers use it to tell a permanent condition from a
/// transient one: a stale cursor means stop paging, a timeout means retry.
class RpcException implements Exception {
  final String? code;
  final String message;

  const RpcException(this.code, this.message);

  /// What the user sees: the PC's own message, without the code prefix the
  /// other error paths add.
  @override
  String toString() => message;
}

/// One entry of the relay's host directory (multi-PC selector).
class RemoteHostInfo {
  final String id;
  final String? label;
  final bool online;
  final int? lastSeenAt;
  /// Host's static X25519 public key (E2EE); null on older relays/PCs.
  final String? e2eePub;
  RemoteHostInfo({
    required this.id,
    required this.label,
    required this.online,
    required this.lastSeenAt,
    this.e2eePub,
  });

  String get displayName => (label != null && label!.trim().isNotEmpty) ? label! : id;
}

class RemoteConnection {
  final String relayUrl; // ws://host:port/ws
  final String deviceId;
  final String deviceLabel;
  /// 扫码带入的一次性配对令牌（首次配对用，成功后不再携带）。
  final String? pairingToken;
  /// 官方账号模式的长期凭证（登录时由 relay 签发，随 hello.auth 携带）。
  /// 非空即代表本次连接走账号链路：不再需要扫码、也不做二维码钉扎。
  final String? deviceToken;
  /// hello_ack 之后令牌必然已被 relay 消费（或已无意义）：之后的重连不再
  /// 重放它——重放只会换来 4003 "pairing token rejected"，还会喂远端的
  /// 失败锁计数。长期凭证（deviceSecret）照常携带，重连靠它免扫码。
  @visibleForTesting
  bool pairingTokenSpent = false;
  /// 扫码载荷指定的目标 PC；hello 阶段即携带，配对绑定依赖它。
  final String? targetHostId;

  WebSocketChannel? _channel;
  String? _hostId;
  /// 账号链路：hello_ack.userId 与本账号的设备目录（含电脑）。
  String? _userId;
  List<AccountDevice> _accountDevices = const [];
  /// 账号凭证被 relay 撤销（4003 device revoked / password reset / …）。
  bool _accountAuthRevoked = false;
  Future<void> _handshakeFuture = Future<void>.value();
  /// 已配对设备的长期凭证（relay 签发、本地持久化）。
  String? _deviceSecret;
  /// E2EE：本次连接的临时密钥对（每次 connect 重新生成，不落盘）。
  E2eeKeyPair? _deviceKeys;
  E2eeSeal? _seal;
  E2eeOpen? _open;
  /// hello_ack 要求密文且密钥就绪：之后的路由帧全部 E2EE。
  bool _cipherMode = false;
  String? _handshakeError;
  /// 服务器主动断链时的关闭码/原因（如 4003 "pairing required"）；用于在
  /// UI 呈现真实失败原因，而不是笼统的 "not connected"。
  int? _lastCloseCode;
  String? _lastCloseReason;
  /// Device-chosen target host (multi-PC); falls back to the relay's first
  /// online host when null.
  String? _preferredHostId;
  List<RemoteHostInfo> _knownHosts = const [];
  LinkState state = LinkState.disconnected;
  /// hello_ack received? Until then only `hello` may leave; routed payloads
  /// (request/subscribe) queue — the relay drops frames without hostId.
  bool _helloAcked = false;
  bool _userDisconnected = false;
  Timer? _reconnectTimer;
  final _outbox = <Object>[];
  final _stateController = StreamController<LinkState>.broadcast();
  final _eventsController = StreamController<RemoteSessionEvent>.broadcast();
  final _hostsController = StreamController<List<RemoteHostInfo>>.broadcast();
  final _revokedController = StreamController<void>.broadcast();
  final _pending = <String, Completer<Map<String, dynamic>>>{};
  final _random = Random.secure();
  int _requestSeq = 0;

  RemoteConnection({
    required this.relayUrl,
    required this.deviceId,
    required this.deviceLabel,
    this.pairingToken,
    this.deviceToken,
    this.targetHostId,
    this.onAccountRevokedCallback,
  }) : _hostId = targetHostId;

  /// 账号凭证被 relay 撤销时的回调（UI 据此回到登录页）。也可订阅
  /// [onAccountRevoked] 流；判定以 [accountAuthRevoked] 为准。
  void Function()? onAccountRevokedCallback;

  Stream<LinkState> get onState => _stateController.stream;
  Stream<RemoteSessionEvent> get onEvent => _eventsController.stream;
  /// relay 推送的账号设备目录变化（`account.devices.changed` 与 hello_ack）。
  Stream<List<RemoteHostInfo>> get onHostsChanged => _hostsController.stream;
  /// 账号凭证被撤销（只推一次）。
  Stream<void> get onAccountRevoked => _revokedController.stream;

  /// 本次连接是否走官方账号链路（hello 携带 deviceToken）。
  bool get isAccountMode => (deviceToken ?? '').isNotEmpty;
  /// hello_ack 返回的本账号 userId（非账号模式为 null）。
  String? get userId => _userId;
  /// 账号设备目录（手机/电脑，含在线状态）。
  List<AccountDevice> get accountDevices => List.unmodifiable(_accountDevices);
  /// relay 以 4003 + 撤销原因结束了本链路：重连无意义，必须重新登录。
  bool get accountAuthRevoked => _accountAuthRevoked;
  bool get isReady => state == LinkState.ready;
  String? get hostId => _hostId;
  String? get deviceSecret => _deviceSecret;
  List<RemoteHostInfo> get knownHosts => List.unmodifiable(_knownHosts);
  String? get preferredHostId => _preferredHostId;
  /// E2EE 握手错误（如主机公钥与钉扎不符）；非 null 时链路已拒绝。
  String? get handshakeError => _handshakeError;
  /// 最近一次断链的 WebSocket 关闭码/原因（服务器拒绝时非 null）。
  int? get lastCloseCode => _lastCloseCode;
  String? get lastCloseReason => _lastCloseReason;

  /// 面向用户的最近一次失败原因：优先握手拒绝（E2EE/钉扎），其次服务器
  /// 主动断链（配对被拒、协议违规等），兜底 null。请求超时类错误不在此列。
  String? describeLastFailure() {
    if (_handshakeError != null) return _handshakeError;
    final reason = _lastCloseReason;
    if (_lastCloseCode == null) return null;
    switch (_lastCloseCode) {
      case 4003:
        // 账号链路：relay 撤销了 deviceToken（设备被移除、改密码、注销、
        // 身份校验失败）。给出登录入口而不是"重新扫码"。
        final accountReason = accountRevokedMessage(reason);
        if (accountReason != null) return accountReason;
        if (reason != null && reason.contains('pairing token')) {
          return '配对二维码已过期或已被使用，请在电脑端重新打开「设备配对」扫码';
        }
        return '配对已失效，可能已在电脑端移除了此设备，请重新扫描电脑端二维码';
      case 4002:
        return '连接被中继拒绝（协议违规）${reason == null || reason.isEmpty ? '' : '：$reason'}';
      case 4000:
        return '连接被中继拒绝（协议版本不匹配）：请更新手机端与电脑端到相同版本';
      case 4001:
        return '连接被中继拒绝（缺少设备标识）：请清除应用数据后重试';
      case 1008:
        return '连接被中继拒绝（请求频率超限），请稍后重试';
      default:
        return reason == null || reason.isEmpty ? null : '连接关闭（$_lastCloseCode）：$reason';
    }
  }

  /// 最近一次断链是否为配对被拒（4003）：首页据此给出"重新扫码"直达入口，
  /// 而不是让用户对着一成不变的红色横幅干等。账号链路的 4003 是凭证被
  /// 撤销（见 [accountAuthRevoked]），不属于扫码恢复路径。
  bool get lastFailureWasPairingReject => _lastCloseCode == 4003 && !_accountAuthRevoked;

  /// 失败是否为终态（凭证被拒 / 主机身份不符）：拿同一份材料重连永远是
  /// 同一个结果，只有重新扫码配对能恢复。此时本机缓存的会话列表也不再
  /// 可信——它属于上一次配对，首页据此清空列表并作废缓存。
  bool get isTerminalFailure => isTerminalFailureFor(_lastCloseCode, _handshakeError);

  /// 终态判定（便于单测）：握手拒绝（E2EE 钉扎不符等）与 4003 配对拒绝
  /// 都不会因为重试而改变；4002/4000/1008 等是环境/协议问题，重连有意义。
  @visibleForTesting
  static bool isTerminalFailureFor(int? closeCode, String? handshakeError) =>
      handshakeError != null || closeCode == 4003;

  /// 账号凭证被撤销的 4003 原因（契约指定四种）：这类断链只有重新登录能
  /// 恢复，客户端必须停掉自动重连并把 UI 送回登录页。
  @visibleForTesting
  static bool isAccountAuthRevoked(int? closeCode, String? closeReason) =>
      closeCode == 4003 && accountRevokedMessage(closeReason) != null;

  /// 撤销原因 -> 面向用户的说明；非撤销类原因返回 null。
  static String? accountRevokedMessage(String? closeReason) {
    if (closeReason == null || closeReason.isEmpty) return null;
    final text = closeReason.toLowerCase();
    if (text.contains('device revoked')) return '此手机已在账号中被移除，请重新登录';
    if (text.contains('password reset')) return '账号密码已被重置，请用新密码重新登录';
    if (text.contains('account deleted')) return '账号已注销，无法继续使用';
    if (text.contains('account auth failed')) return '登录状态已失效，请重新登录';
    return null;
  }

  /// 当前目标主机是否已知且离线（离线时请求会直接失败，不再等 30s 超时）。
  bool get isTargetHostOffline {
    final id = _hostId;
    if (id == null || _knownHosts.isEmpty) return false;
    for (final host in _knownHosts) {
      if (host.id == id) return !host.online;
    }
    return false;
  }

  /// Manual reconnect (settings page): drop the link and dial again.
  Future<void> reconnect() async {
    disconnect();
    _userDisconnected = false;
    await connect();
  }

  /// 多 PC：切换目标主机并刷新 hello_ack（后续 RPC 自动路由到新 host）。
  Future<void> selectHost(String hostId) async {
    _preferredHostId = hostId;
    // Selecting the host we already target must NOT drop the in-memory
    // credential: right after a scan, the pairing hello_ack races the home
    // page's restore-selection call into here — clearing _deviceSecret (and
    // reconnecting before the async saveDeviceSecret lands on disk) discards
    // a just-issued secret. That 220ms re-hello replaying a consumed token
    // came from exactly this window.
    if (hostId == _hostId) return;
    // The credential is per host: point hello at the new target and reload
    // its own deviceSecret before re-handshaking.
    _hostId = hostId;
    _deviceSecret = null;
    await reconnect();
  }

  /// 多 PC：向 relay 请求最新主机目录。
  void refreshHosts() {
    _sendEnvelopeWithControl('hosts.list', {'kind': 'hosts.list'});
  }

  /// 让 relay 删掉本设备与某台电脑的配对绑定。手机端随后清本地凭证；
  /// 其他电脑的绑定不受影响。控制帧为明文元数据，在 cipher gate 之前处理。
  void unbindHost(String hostId) {
    _sendEnvelopeWithControl('pair.unbind', {'kind': 'pair.unbind', 'hostId': hostId});
  }

  void _setState(LinkState next) {
    state = next;
    _stateController.add(next);
  }

  Future<void> connect() async {
    if (state == LinkState.ready || state == LinkState.connecting) return;
    _setState(LinkState.connecting);
    final uri = Uri.parse('$relayUrl?role=device');
    // 30s 应用层心跳：dart:io 的 ping 无应答会主动断链并触发 onError——
    // 否则 NAT 超时/对端消失时 socket 半开，重连循环永远等不到 close 事件。
    final channel = IOWebSocketChannel.connect(uri, pingInterval: const Duration(seconds: 30));
    _channel = channel;
    try {
      await channel.ready;
    } catch (err) {
      _setState(LinkState.disconnected);
      _scheduleReconnect();
      throw StateError('relay connect failed: $err');
    }
    channel.stream.listen(
      (data) => _onFrame(data is String ? data : utf8.decode(data as List<int>)),
      onDone: () => _onLinkDown('link closed'),
      onError: (_) => _onLinkDown('link error'),
    );
    // Resolve the target before hello: the credential is scoped to
    // (device, host) and the relay validates it against the same hostId.
    // No legacy fallback — an upgraded phone must re-scan each PC once.
    _hostId ??= targetHostId ?? _preferredHostId ?? await loadPreferredHost();
    // 账号链路不读配对凭证：那属于扫码关系，带着它只会被 relay 当成
    // 遗留配对尝试，且账号主机由 hello_ack.hosts 下发。
    _deviceSecret = isAccountMode
        ? null
        : await loadDeviceSecret(
            deviceId,
            relayUrl: relayUrl,
            hostId: _hostId ?? '',
          );
    // E2EE: ephemeral X25519 key pair per connection; the host derives the
    // shared secret from our public key + its static key.
    _deviceKeys = await E2eeKeyPair.generate();
    _seal = null;
    _open = null;
    _cipherMode = false;
    _handshakeError = null;
    _lastCloseCode = null;
    _lastCloseReason = null;
    final auth = buildAuth(_deviceSecret);
    // Ready only after the relay confirms the hello and hands us a hostId;
    // queued payloads flush then (see _onFrame / _sendEnvelope).
    _sendEnvelope(helloPayload(role: 'device', label: deviceLabel, auth: auth, e2eePub: _deviceKeys!.publicKey));
  }

  /// Connect and wait for the initial handshake to reach [LinkState.ready] or
  /// fail back to [LinkState.disconnected] (e.g. 4003 pairing rejected).
  Future<bool> connectAndWaitHandshake({Duration timeout = const Duration(seconds: 10)}) async {
    final completer = Completer<bool>();
    late final StreamSubscription<LinkState> sub;
    sub = onState.listen((next) {
      if (next == LinkState.ready && !completer.isCompleted) {
        completer.complete(true);
      } else if (next == LinkState.disconnected && !completer.isCompleted) {
        completer.complete(false);
      }
    });
    try {
      await connect();
      if (state == LinkState.ready && !completer.isCompleted) return true;
      if (state == LinkState.disconnected && !completer.isCompleted) return false;
      return await completer.future.timeout(timeout, onTimeout: () => false);
    } finally {
      await sub.cancel();
    }
  }

  /// PC host restarts change the hostId; a stale id makes the relay drop
  /// every routed frame, so reconnect (fresh hello → fresh hostId) on any
  /// link loss unless the user disconnected on purpose.
  void _onLinkDown(String reason) {
    // 服务器主动断链时 adapter 已收到 Close 帧：把关闭码/原因留在连接对象
    // 上（_lastCloseCode/_lastCloseReason），供 UI 呈现真实原因。注意
    // connect() 会在下次拨号时清空它们，所以这是"最近一次失败"的快照。
    _lastCloseCode = _channel?.closeCode;
    _lastCloseReason = _channel?.closeReason;
    _handleLinkDown(reason);
  }

  /// 断链状态机（与传输层解耦，便于单测直接注入关闭码/原因）。
  void _handleLinkDown(String reason) {
    // 带着一次性 token 被 4003 拒：该 token 已被消费/过期/不属于本
    // relay，重试永远不会成功，还会喂远端的失败锁计数——立即停用。
    if (shouldRetirePairingToken(_lastCloseCode, _lastCloseReason, pairingTokenSpent)) {
      pairingTokenSpent = true;
    }
    // 账号凭证被撤销：重连只会一直 4003，必须停掉自动重连并通知 UI
    // 回到登录页（契约 §3）。
    if (isAccountAuthRevoked(_lastCloseCode, _lastCloseReason) && !_accountAuthRevoked) {
      _accountAuthRevoked = true;
      final callback = onAccountRevokedCallback;
      if (callback != null) {
        scheduleMicrotask(callback);
      }
      _revokedController.add(null);
    }
    // 凭证被拒是终态：同一份 deviceSecret 再拨一次还是 4003，热循环只会
    // 喂远端的失败锁计数。停掉重连，等用户重新扫码（见自愈入口）。
    if (isTerminalFailure) _userDisconnected = true;
    _helloAcked = false;
    _outbox.clear();
    _failPending(reason);
    _resetCipher();
    _setState(LinkState.disconnected);
    _scheduleReconnect();
  }

  void _resetCipher() {
    _seal = null;
    _open = null;
    _cipherMode = false;
    _deviceKeys = null;
    _sendChain = Future<void>.value();
  }

  void _failPending(String reason) {
    for (final completer in _pending.values) {
      if (!completer.isCompleted) completer.completeError(StateError('not connected: $reason'));
    }
    _pending.clear();
  }

  void _scheduleReconnect() {
    if (_userDisconnected) return;
    _reconnectTimer?.cancel();
    // 指数退避：relay 拒绝（如配对失败）时 2s 热循环只会空转并喂远端
    // 失败锁计数；握手成功后归零（见 hello_ack）。
    final delay = Duration(milliseconds: reconnectDelayMs(_reconnectAttempts));
    _reconnectAttempts += 1;
    _reconnectTimer = Timer(delay, () {
      if (_userDisconnected) return;
      connect().catchError((_) {});
    });
  }

  static const _reconnectBaseMs = 2000;
  static const _reconnectMaxMs = 60000;
  int _reconnectAttempts = 0;

  /// 重连退避曲线：2s、4s、8s、16s、32s，60s 封顶（attempt = 连续失败次数）。
  @visibleForTesting
  static int reconnectDelayMs(int attempt) {
    final step = attempt < 0 ? 0 : (attempt > 5 ? 5 : attempt);
    final ms = _reconnectBaseMs * (1 << step);
    return ms > _reconnectMaxMs ? _reconnectMaxMs : ms;
  }

  /// hello 的 auth 材料：账号链路携带长期 deviceToken，扫码链路携带
  /// deviceSecret；一次性配对令牌只在未消费时带上。
  @visibleForTesting
  Map<String, dynamic> buildAuth(String? deviceSecret) => <String, dynamic>{
    if (isAccountMode) 'deviceToken': deviceToken,
    if (deviceSecret != null && deviceSecret.isNotEmpty) 'deviceSecret': deviceSecret,
    if (!pairingTokenSpent && pairingToken != null && pairingToken!.isNotEmpty)
      'pairingToken': pairingToken,
  };

  /// 断链后是否应停用一次性配对令牌：只有"带着 token 被 4003 以
  /// `pairing token rejected` 拒绝"才算——token 已消费/过期/不属于本
  /// relay，再无重试价值。纯判定便于单测。
  @visibleForTesting
  static bool shouldRetirePairingToken(int? closeCode, String? closeReason, bool alreadySpent) {
    if (alreadySpent) return false;
    if (closeCode != 4003) return false;
    return closeReason != null && closeReason.startsWith('pairing token rejected');
  }

  void disconnect() {
    _userDisconnected = true;
    _reconnectTimer?.cancel();
    _channel?.sink.close();
    _channel = null;
    _helloAcked = false;
    _outbox.clear();
    _failPending('disconnected');
    _resetCipher();
    // 主动断链不算失败：清掉上一次的快照，避免 UI 呈现过时原因。
    _lastCloseCode = null;
    _lastCloseReason = null;
    _setState(LinkState.disconnected);
  }

  String _nextNonce() {
    final bytes = List<int>.generate(12, (_) => _random.nextInt(256));
    return base64UrlEncode(bytes);
  }

  void _sendEnvelope(Object payload) {
    final isHello = payload is Map && payload['kind'] == 'hello';
    if (!_helloAcked && !isHello) {
      // Relay drops routed frames lacking hostId; hold them until the
      // handshake completes.
      _outbox.add(payload);
      return;
    }
    _emitEnvelope(payload, deviceId: deviceId, hostId: _hostId);
  }

  /// Frame writer shared by the outbox flush and direct sends. In cipherMode
  /// every routed payload is sealed (header fields go into the AAD, so the
  /// envelope we send is exactly the envelope the receiver authenticates).
  void _emitEnvelope(Object payload, {String? deviceId, String? hostId, String? control}) {
    final seal = _seal;
    if (_cipherMode && seal != null && payload is! Map) {
      // Ciphertext payloads are built by seal() — only WireMessage maps are
      // routed here; anything else is a protocol bug.
      return;
    }
    if (_cipherMode && seal != null && payload is Map && (payload['kind'] != 'hello')) {
      final header = <String, dynamic>{
        'v': protocolVersion,
        'traceId': _nextNonce(),
        'ts': DateTime.now().millisecondsSinceEpoch,
        'nonce': _nextNonce(),
        'role': 'device',
        'deviceId': ?deviceId,
        'hostId': ?hostId,
      };
      _enqueueSealed(seal, header, payload, control: control);
      return;
    }
    final envelope = RemoteEnvelope(
      traceId: _nextNonce(),
      nonce: _nextNonce(),
      role: 'device',
      deviceId: deviceId,
      hostId: hostId,
      control: control,
      payload: payload,
    );
    _channel?.sink.add(envelope.encode());
  }

  /// Serialize sealed sends so concurrent seals (e.g. an outbox flush) keep
  /// their enqueue order on the wire.
  Future<void> _sendChain = Future<void>.value();

  void _enqueueSealed(E2eeSeal seal, Map<String, dynamic> header, Object payload, {String? control}) {
    _sendChain = _sendChain
        .then((_) => _sendSealed(seal, header, payload, control: control))
        .catchError((_) {});
  }

  Future<void> _sendSealed(E2eeSeal seal, Map<String, dynamic> header, Object payload, {String? control}) async {
    final parts = await seal.seal(payload, header);
    final envelope = RemoteEnvelope(
      traceId: header['traceId'] as String,
      nonce: header['nonce'] as String,
      role: 'device',
      deviceId: header['deviceId'] as String?,
      hostId: header['hostId'] as String?,
      e2eePub: parts.e2eePub,
      cipher: parts.cipher,
      control: control,
      payload: parts.payload,
      ts: header['ts'] as int,
    );
    _channel?.sink.add(envelope.encode());
  }

  /// Envelope-level control frame (e.g. hosts.list): no payload routing, so
  /// it may leave before hello completes.
  void _sendEnvelopeWithControl(String control, Object payload) {
    final envelope = RemoteEnvelope(
      traceId: _nextNonce(),
      nonce: _nextNonce(),
      role: 'device',
      deviceId: deviceId,
      control: control,
      payload: payload,
    );
    _channel?.sink.add(envelope.encode());
  }

  void _flushOutbox() {
    if (_outbox.isEmpty) return;
    final queued = List<Object>.of(_outbox);
    _outbox.clear();
    for (final payload in queued) {
      _sendEnvelope(payload);
    }
  }

  void _onFrame(String text) {
    Map<String, dynamic> envelopeMap;
    try {
      envelopeMap = jsonDecode(text) as Map<String, dynamic>;
    } catch (_) {
      return;
    }
    if (envelopeMap['v'] != protocolVersion) return;
    final payload = envelopeMap['payload'];

    // E2EE routed frame: decrypt asynchronously before dispatch. Failures are
    // silent drops (tamper/replay) — the link stays up, matching the gateway.
    if (payload is String && envelopeMap['cipher'] is Map) {
      unawaited(_onEncryptedFrame(envelopeMap, payload));
      return;
    }
    if (payload is! Map<String, dynamic>) return;
    _dispatchPayload(payload);
  }

  Future<void> _onEncryptedFrame(Map<String, dynamic> envelopeMap, String ciphertext) async {
    final opened = _open;
    if (opened == null) return;
    try {
      final envelope = RemoteEnvelope.fromJson(envelopeMap);
      final clear = await opened.open(
        cipher: (envelopeMap['cipher'] as Map).cast<String, String>(),
        payload: ciphertext,
        header: envelope.aadHeader(),
      );
      if (clear is Map<String, dynamic>) _dispatchPayload(clear);
    } catch (_) {
      return;
    }
  }

  void _dispatchPayload(Map<String, dynamic> payload) {
    switch (payload['kind']) {
      case 'hello_ack':
        // 握手被 relay 接受：令牌已消费（或已被凭证回退取代），重连退避
        // 归零。此后的重连只带 deviceSecret，不再重放一次性 token。
        pairingTokenSpent = true;
        _reconnectAttempts = 0;
        // 账号链路：relay 用 deviceToken 认证后返回本账号 userId 与设备目录。
        final ackUserId = payload['userId'];
        if (ackUserId is String && ackUserId.isNotEmpty) _userId = ackUserId;
        final ackDevices = payload['accountDevices'];
        if (ackDevices is List) _accountDevices = _parseAccountDevices(ackDevices);
        // Handshake confirmed. The relay tells us which host to address
        // (spec §4); every routed envelope must carry this hostId or the
        // relay closes the link with "missing target id". 多 PC：ack 还带
        // 已知主机目录（在线+离线），供设备选择器展示/切换；设备已指定的
        // preferredHostId 优先于 relay 的第一台在线主机。
        final hosts = payload['hosts'];
        if (hosts is List) {
          _knownHosts = _parseHosts(hosts);
          _notifyHosts();
        }
        // 账号链路兼容：某些 relay 版本只在 accountDevices 里给全量设备，
        // 没有 hosts 时从设备目录推导主机列表。
        if (isAccountMode && _knownHosts.isEmpty && _accountDevices.isNotEmpty) {
          _knownHosts = _hostsFromAccountDevices(_accountDevices);
          _notifyHosts();
        }
        final hid = payload['hostId'];
        String? resolved = hid is String && hid.isNotEmpty ? hid : null;
        // 配对成功：凭证按二维码指定的电脑分别保存，后续连接免扫码。
        // 必须绑定 targetHostId（relay 的 pairDevice 用的就是它），不能用
        // hello_ack 里「第一台在线主机」的 id，否则会存错主机。
        final issuedSecret = payload['deviceSecret'];
        if (issuedSecret is String && issuedSecret.isNotEmpty) {
          final pairedHostId = targetHostId ?? _hostId ?? '';
          _deviceSecret = issuedSecret;
          _hostId = pairedHostId;
          _preferredHostId = pairedHostId;
          unawaited(saveDeviceSecret(
            deviceId,
            issuedSecret,
            relayUrl: relayUrl,
            hostId: pairedHostId,
          ));
          unawaited(savePreferredHost(pairedHostId));
        }
        if (_preferredHostId != null &&
            _knownHosts.any((h) => h.id == _preferredHostId) &&
            resolved != _preferredHostId) {
          resolved = _preferredHostId;
        }
        // 账号链路自动联机：relay 下发的就是本账号的主机，没有扫码目标时
        // 默认落到首选（否则第一台在线）电脑，免去一步手动选择。
        if (isAccountMode && (resolved == null || resolved.isEmpty)) {
          final preferred = _preferredHostId;
          if (preferred != null && _knownHosts.any((h) => h.id == preferred)) {
            resolved = preferred;
          } else {
            final online = _knownHosts.where((h) => h.online);
            if (online.isNotEmpty) resolved = online.first.id;
          }
        }
        if (resolved != null && resolved.isNotEmpty && resolved != _hostId) {
          _hostId = resolved;
        }
        if (!_helloAcked) {
          _helloAcked = true;
          _handshakeFuture = _finishHandshake(payload).catchError((Object err) {
            // 握手内部异常（如主机公钥格式非法）不能把 UI 卡在 connecting。
            _handshakeError = '端到端加密握手失败：$err';
            _userDisconnected = true;
            _channel?.sink.close();
            _setState(LinkState.disconnected);
          });
        }
        break;
      case 'hosts.list.result':
        final hosts = payload['hosts'];
        if (hosts is List) {
          _knownHosts = _parseHosts(hosts);
          _notifyHosts();
        }
        break;
      case 'account.devices.changed':
        // relay 推送的同账号设备目录（登录/下线/撤销/退出登录）：在线状态
        // 与 e2eePub 随之一并刷新，首页主机选择器无需重新 hello。
        _applyAccountDevices(payload['devices']);
        break;
      case 'event':
        final event = WireEvent.fromJson(payload);
        _eventsController.add(RemoteSessionEvent(event.topic, event.key, event.data));
        break;
      case 'response':
        final response = WireResponse.fromJson(payload);
        final completer = _pending.remove(response.id);
        if (completer != null && !completer.isCompleted) {
          if (response.ok) {
            completer.complete(response.result == null ? <String, dynamic>{} : Map<String, dynamic>.from(response.result as Map));
          } else {
            final error = response.error;
            completer.completeError(
              RpcException(error?['code'] as String?, (error?['message'] as String?) ?? 'rpc error'),
            );
          }
        }
        break;
      default:
        break;
    }
  }

  static List<RemoteHostInfo> _parseHosts(List<dynamic> hosts) => [
        for (final h in hosts)
          if (h is Map)
            RemoteHostInfo(
              id: h['id'] as String? ?? '',
              label: h['label'] as String?,
              online: h['online'] == true,
              lastSeenAt: (h['lastSeenAt'] as num?)?.toInt(),
              e2eePub: h['e2eePub'] as String?,
            ),
      ];

  static List<AccountDevice> _parseAccountDevices(List<dynamic> devices) => [
        for (final d in devices)
          if (d is Map) AccountDevice.fromJson(Map<String, dynamic>.from(d)),
      ];

  static List<RemoteHostInfo> _hostsFromAccountDevices(List<AccountDevice> devices) => [
        for (final d in devices)
          if (d.isHost)
            RemoteHostInfo(
              id: d.deviceId,
              label: d.label,
              online: d.online,
              lastSeenAt: d.lastSeenAt,
              e2eePub: d.e2eePublicKey,
            ),
      ];

  /// 同步 relay 推送的账号设备目录（`account.devices.changed`）。
  ///
  /// host 角色的条目同时映射成主机目录，因此在线/离线、label 与 e2eePub
  /// 变化会让 `knownHosts` 立刻跟上，监听者（首页/设置页）无需重连。
  void _applyAccountDevices(Object? raw) {
    if (raw is! List) return;
    _accountDevices = _parseAccountDevices(raw);
    if (isAccountMode) {
      _knownHosts = _hostsFromAccountDevices(_accountDevices);
    }
    _notifyHosts();
  }

  void _notifyHosts() => _hostsController.add(knownHosts);

  /// hello_ack 收尾：E2EE 主机身份校验/钉扎 → 建立会话密钥 → ready。
  /// cipherRequired 而拿不到主机公钥时拒绝连接（绝不降级明文）。
  Future<void> _finishHandshake(Map<String, dynamic> ackPayload) async {
    final hostId = _hostId;
    final cipherRequired = ackPayload['cipherRequired'] == true;
    String? hostPub;
    if (hostId != null) {
      for (final h in _knownHosts) {
        if (h.id == hostId) {
          hostPub = h.e2eePub;
          break;
        }
      }
    }
    if (hostId != null && hostPub != null) {
      final trusted = await verifyHostPin(hostId, hostPub);
      if (!trusted) {
        // Key rotation over the wire is a relay/network MITM signal for the
        // QR (out-of-band anchored) paths — refuse. Account mode is exempt
        // because the relay authenticates the key per account.
        _handshakeError = '主机密钥与已配对记录不符，已拒绝连接（可能遭遇中间人）。请在电脑上重新扫码配对。';
        _cipherMode = false;
        _seal = null;
        _open = null;
        _userDisconnected = true; // no reconnect storm on a refused handshake
        _channel?.sink.close();
        _setState(LinkState.disconnected);
        return;
      }
    }
    if (cipherRequired) {
      final deviceKeys = _deviceKeys;
      if (hostPub == null || deviceKeys == null) {
        _handshakeError = 'relay 要求端到端加密，但未取得主机公钥。';
        _channel?.sink.close();
        _setState(LinkState.disconnected);
        return;
      }
      _seal = await E2eeSeal.create(own: deviceKeys, peerPublicKey: hostPub, isDevice: true);
      _open = await E2eeOpen.create(own: deviceKeys, peerPublicKey: hostPub, isDevice: true);
      _cipherMode = true;
    } else {
      _cipherMode = false;
      _seal = null;
      _open = null;
    }
    _setState(LinkState.ready);
    // 握手成功才记住地址：失败的尝试不覆盖上一次可用配置。
    unawaited(saveLastRelayUrl(relayUrl));
    _flushOutbox();
  }

  /// E2EE 主机身份校验（握手阶段，先于密钥协商）。
  ///
  /// - 扫码 / 自建链路：TOFU 钉扎。首次见到的公钥落盘，之后不一致就拒绝
  ///   ——扫码携带的 e2eePub 是带外锚点，不能静默轮换。
  /// - 官方账号链路：`hello_ack.hosts[].e2eePub` 是 relay 按账号授权下发的
  ///   同账号主机公钥，等价于服务端认证，不要求二维码钉扎。E2EE 握帧照旧
  ///   （见 [_finishHandshake]），所有路由帧仍然是 X25519 + AES-GCM 密文。
  @visibleForTesting
  Future<bool> verifyHostPin(String hostId, String hostPub) async {
    if (isAccountMode) return true;
    final pinned = await loadPinnedHostPub(hostId, relayUrl: relayUrl);
    if (pinned != null && pinned != hostPub) return false;
    if (pinned == null) await savePinnedHostPub(hostId, hostPub, relayUrl: relayUrl);
    return true;
  }

  // -- test hooks ----------------------------------------------------------

  /// 单测入口：直接注入 hello_ack / account.devices.changed 等 payload。
  @visibleForTesting
  void applyPayloadForTest(Map<String, dynamic> payload) => _dispatchPayload(payload);

  /// hello_ack 触发的握手收尾 future（测试等待 E2EE 建立完成）。
  @visibleForTesting
  Future<void> get pendingHandshake => _handshakeFuture;

  /// 单测入口：注入关闭码/原因，跑真实的断链状态机。
  @visibleForTesting
  void handleLinkDownForTest(int? closeCode, String? closeReason) {
    _lastCloseCode = closeCode;
    _lastCloseReason = closeReason;
    _handleLinkDown('link closed');
  }

  /// 单测入口：为 cipherRequired 握手预置临时密钥对。
  @visibleForTesting
  Future<void> seedDeviceKeysForTest() async {
    _deviceKeys ??= await E2eeKeyPair.generate();
  }

  /// E2EE 是否已真正建立（账号模式信任不意味着放弃加密）。
  @visibleForTesting
  bool get cipherReady => _cipherMode && _seal != null && _open != null;

  /// 单测用：断链后是否仍会自动重连。
  @visibleForTesting
  bool get autoReconnectEnabled => !_userDisconnected;

  /// Allowlist-checked request; denies client-side before anything is sent.
  /// While the handshake is still in flight the frame queues (flushed on
  /// hello_ack), so callers may fire immediately after connect().
  Future<Map<String, dynamic>> request(String method, Object? params) async {
    if (!isMethodAllowed(method)) {
      throw StateError('method not allowed: $method');
    }
    if (state == LinkState.disconnected) throw StateError('not connected');
    // 目标电脑离线：relay 会丢弃路由帧，等 30s 超时对用户毫无意义。
    if (isTargetHostOffline) throw StateError('所选电脑当前离线，等待它重新上线');
    final id = 'req-${++_requestSeq}-$_nextNonce';
    final completer = Completer<Map<String, dynamic>>();
    _pending[id] = completer;
    _sendEnvelope(WireRequest(id, method, params).toJson());
    return completer.future.timeout(const Duration(seconds: 30));
  }

  /// agent.command with an allowlist check on the command type.
  Future<Map<String, dynamic>> agentCommand(String sessionId, Map<String, dynamic> command) async {
    final type = command['type'] as String?;
    if (type == null || !isAgentCommandTypeAllowed(type)) {
      throw StateError('agent command type not allowed: $type');
    }
    return request('agent.command', {'sessionId': sessionId, 'command': command});
  }

  /// Subscribe to a session's event stream (explicit key only). Queues while
  /// the handshake is in flight, like request().
  Future<void> subscribe(String topic, String key) async {
    if (!isSubscriptionAllowed(topic, key)) {
      throw StateError('subscription denied: $topic/$key');
    }
    if (state == LinkState.disconnected) throw StateError('not connected');
    final id = 'sub-${++_requestSeq}';
    _sendEnvelope({'kind': 'subscribe', 'id': id, 'topic': topic, 'key': key});
  }

  Future<void> unsubscribe(String topic, String key) async {
    final id = 'unsub-${++_requestSeq}';
    _sendEnvelope({'kind': 'unsubscribe', 'id': id, 'topic': topic, 'key': key});
  }
}
