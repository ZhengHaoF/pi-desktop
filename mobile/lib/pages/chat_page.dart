/// Chat page bound to a real PC session: history from sessions.get, live
/// agent.events stream, prompt / steer commands, approval cards, abort.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show ScrollDirection;
import 'package:flutter/services.dart';
import '../core/app_theme.dart';
import '../core/chat_scroll_policy.dart';
import '../core/image_attachments.dart';
import '../core/image_cache.dart';
import '../core/remote_connection.dart';
import '../widgets/ask_sheet.dart';
import '../widgets/chat_image.dart';
import '../widgets/extension_ui_card.dart';
import '../widgets/goal_panel.dart';
import '../widgets/image_attachments_bar.dart';
import '../widgets/image_block.dart';
import '../widgets/markdown_text.dart';
import '../widgets/model_picker_sheet.dart';
import '../widgets/session_models.dart';
import '../widgets/text_selection_menu.dart';
import '../widgets/tool_action_title.dart';
import '../widgets/transcript_groups.dart';
import '../widgets/ui_kit.dart';

/// PC `agentState.running` means the session object is still alive
/// (`isAlive()`), NOT that a turn is in flight. A turn is running only when
/// the runtime snapshot returned by `get_state` says so; the desktop makes
/// the same distinction in useAgentSession.ts. Reading `running` here made
/// every live session look like "turn in progress", so the first message was
/// sent as `steer` and sat in pi's steering queue with no run to consume it.
bool turnRunningFromAgentState(Object? agentState) {
  if (agentState is! Map) return false;
  final runtime = agentState['state'];
  if (runtime is! Map) return false;
  return runtime['isStreaming'] == true || runtime['isPromptRunning'] == true;
}

class ChatPage extends StatefulWidget {
  const ChatPage({
    required this.connection,
    required this.title,
    this.sessionId,
    this.newTaskCwd,
    this.newTaskModel,
    this.pickImages,
    this.onOpenDrawer,
    this.subtitle,
    this.onSubtitleTap,
    this.headerActions,
    this.offlineBanner,
    this.onSessionCreated,
    super.key,
  }) : assert(sessionId != null || newTaskCwd != null, "ChatPage 需要 sessionId 或 newTaskCwd");

  final RemoteConnection connection;
  /// 已存在的会话；null 表示「新任务」页，PC 上还没有会话文件。
  final String? sessionId;
  final String title;
  /// 新任务的目标项目目录。与桌面端 useAgentSession 同序：进页不建会话、
  /// 不发回合，第一条消息发出时才 ensure_session，再把这句 prompt 送过去。
  final String? newTaskCwd;
  /// 新任务时用户显式选择的模型；null 表示跟随 PC 的默认模型。
  final Map<String, String>? newTaskModel;
  /// Optional picker override for widget tests.
  final PickImagesFn? pickImages;
  final VoidCallback? onOpenDrawer;
  final String? subtitle;
  final VoidCallback? onSubtitleTap;
  final List<Widget>? headerActions;
  final Widget? offlineBanner;
  final ValueChanged<String>? onSessionCreated;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> with WidgetsBindingObserver {
  final _promptController = TextEditingController();
  final _scrollController = ScrollController();
  final _lines = <ChatLine>[];
  final _toolIndexByCallId = <String, int>{};
  /// The session's working directory on the PC. Relative paths in a reply
  /// (`![logo](res/icon.png)`) resolve against it, as they do on the desktop.
  String? _cwd;
  /// Decoded bytes for transcript images. One per page: it goes away with the
  /// page, so a session's screenshots are not kept alive after leaving it.
  /// A failed request propagates to the thumbnail, which offers a retry.
  late final _imageCache = TranscriptImageCache(
    (entryId, blockIndex) async {
      final sessionId = _sessionId;
      if (sessionId == null) return null;
      return widget.connection.request('sessions.entryContent', {
        'id': sessionId,
        'entryId': entryId,
        'blockIndex': blockIndex,
      });
    },
    // Pictures the reply names by path are read from the PC's disk. The
    // session id is what lets the PC authorize a path the session referenced.
    readFile: (path) async {
      final sessionId = _sessionId;
      if (sessionId == null) return null;
      return widget.connection.request('files.read', {
        'path': path,
        'sourceSessionId': sessionId,
      });
    },
  );
  final _expandedTools = <String>{};
  final _expandedThinking = <String>{};
  /// Process groups the user opened, keyed by the turn's user message ordinal.
  final _expandedProcessGroups = <String>{};
  /// A finished turn stays unfolded while the reader is away from the bottom;
  /// folding it there would yank their viewport. Cleared when they scroll back.
  bool _holdLastTurnOpen = false;
  /// Ordinal of the live message being streamed, so lines of the same message
  /// share one count in process-group headers. Seeded from history.
  int _liveMessageIndex = -1;
  /// History paging (desktop useSessionHistory parity): the first page holds
  /// the most recent turns and older ones load when the reader reaches the top.
  /// `null` means nothing older is available (or the PC did not paginate).
  String? _previousCursor;
  bool _loadingOlder = false;
  bool _historyExhausted = false;
  /// The last older-page attempt failed for a reason worth retrying. The
  /// cursor is kept, but scrolling no longer retries on its own: one tap does.
  bool _olderLoadFailed = false;
  /// Session ordinal of the oldest loaded message. An older page is numbered
  /// downward from here, so ordinals never collide across however many pages
  /// load. 0 for an unpaged response (everything is loaded).
  int _oldestOrdinal = 0;
  /// Scroll extent just before an older page is prepended, so the viewport
  /// can be held on the same message once the list grows.
  double _maxScrollBeforePrepend = 0;
  /// Same window as the desktop: enough turns to open on, with a byte budget
  /// that keeps a screenshot-heavy session from arriving in one frame.
  /// History window for one page. The desktop uses 20 turns; a phone page is
  /// half that so the first paint is quick and a page stays well inside the
  /// request timeout on a slow link. The byte budget is a backstop, not a
  /// quota: 10 turns of ordinary chat is ~100 KB, and the cap only binds on
  /// turns with very large tool output. It stays because an uncapped page can
  /// grow past what the link can deliver, and then that page can never load —
  /// whereas a capped page degrades to fewer turns and still makes progress.
  static const _historyWindow = {'maxTurns': 10, 'maxBytes': 1024 * 1024};
  /// How close to the top (in pixels) the reader must be for the older page to
  /// load on its own.
  static const double _olderPageTriggerPx = 240;
  final _approvals = <Map<String, dynamic>>[];
  /// Pending ask requests keyed by requestId. The sheet shows one at a time and
  /// the map survives a sheet being dismissed so it can be reopened.
  final _asks = <String, Map<String, dynamic>>{};
  /// Set while the active ask settled elsewhere (desktop answered) — the open
  /// sheet watches it and closes without sending a second answer.
  ValueNotifier<bool>? _askResolvedElsewhere;
  String? _activeAskId;
  bool _askSheetOpen = false;
  String? _error;
  /// sessions.get 还没回来（进页到首帧历史渲染之间）：显示加载指示，
  /// 而不是把"还没加载"误渲染成"空会话"。
  bool _loadingHistory = true;
  StreamSubscription<RemoteSessionEvent>? _events;
  Timer? _renderThrottle;
  bool _pendingRender = false;
  /// 滚动磁吸（对齐桌面端 chat-scroll-policy）：流式输出跟随到底；用户
  /// 上滚立即脱开，滚回距底 96px 内重新吸附。
  bool _scrollMagnetEngaged = true;
  /// 离底状态（驱动悬浮"回到底部"按钮），磁吸脱开且不在底部时为 true。
  bool _awayFromBottom = false;
  Map<String, String>? _currentModel; // {provider, modelId}
  /// Last successful `models.preferences.get`, so the picker opens instantly
  /// instead of waiting for a PC round trip (the PC rebuilds session services
  /// and re-checks provider availability on every call).
  Map<String, dynamic>? _modelPrefs;
  /// Session thinking level from `get_state`; null until the PC answers (and
  /// always null on a new-task page, which has no session yet).
  String? _thinkingLevel;
  /// Display names from the PC catalog, keyed by `provider/modelId`.
  Map<String, String> _modelNames = const {};
  Timer? _modelRefreshDebounce;
  bool _switchingModel = false;
  /// 模型弹层是否已经开着：连点 chip 的第二下必须被吃掉，否则会叠两层弹层。
  bool _modelSheetOpen = false;
  /// 新任务页上用户手动挑过模型：首条消息建会话时按显式选择处理。
  bool _newTaskModelExplicit = false;
  String? _sendingText;
  List<AttachedImage> _sendingImages = const [];
  final List<AttachedImage> _pendingImages = [];
  bool _pickingImages = false;
  bool _awaitingFirst = false;

  bool get _hasPendingSend => _sendingText != null || _sendingImages.isNotEmpty;
  bool _slashOpen = false;
  bool _slashSkillsLoaded = false;
  bool _slashSkillsLoading = false;
  RemoteGoalState? _goalState;
  String? _dismissedGoalKey;
  /// Turn-state mirror (PC `isStreaming` equivalent): true while the agent
  /// is running a turn on the PC. Drives steer-vs-prompt and the queue bar.
  bool _turnRunning = false;
  bool _aborting = false;
  Timer? _queuePollTimer;
  List<String> _steeringQueue = const [];
  List<String> _followUpQueue = const [];
  bool _clearingQueue = false;
  List<Map<String, String>> _slashItems = const [
    {'name': 'compact', 'desc': '压缩上下文，可附指令', 'source': '内置'},
    {'name': 'reload', 'desc': '重载扩展、技能、提示词与工具', 'source': '内置'},
    {'name': 'name', 'desc': '设置会话显示名', 'source': '内置'},
    {'name': 'session', 'desc': '查看会话消息/token/费用统计', 'source': '内置'},
    {'name': 'copy', 'desc': '复制最后一条助手回复', 'source': '内置'},
    {'name': 'goal', 'desc': '描述目标与验收标准，Agent 自主执行并自检直到验收', 'source': '扩展'},
    {'name': 'mcp', 'desc': '在桌面设置中管理 MCP 服务', 'source': '扩展'},
  ];
  String? _sessionId;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _sessionId = widget.sessionId;
    if (_sessionId == null) {
      // 新任务：PC 上还没有会话文件可读，直接进空态。会话在首条消息发出
      // 时才创建（ensure_session），因此这里不能触发任何 agent 回合。
      _loadingHistory = false;
      _currentModel = widget.newTaskModel;
      // A new task's directory is known up front; it becomes the session cwd.
      _cwd = widget.newTaskCwd;
      unawaited(_loadModelNames());
      unawaited(_loadSlashSkills());
    } else {
      _attach(_sessionId!);
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Reconcile the chip when the user returns to the app, even if the
    // sessions.changed event was missed while suspended.
    if (state == AppLifecycleState.resumed) _scheduleModelRefresh();
  }

  Future<void> _attach(String sessionId, {bool loadHistory = true}) async {
    _events ??= widget.connection.onEvent.listen(_onEvent);
    try {
      await widget.connection.subscribe('agent.events', sessionId);
      await widget.connection.subscribe('agent.running', sessionId);
      // PC writes model_change / messages into the session file; the watcher
      // broadcasts sessions.changed. Use it to keep the model chip in sync.
      await widget.connection.subscribe('sessions.changed', sessionId);
      // Mirrored dialogs; subscribing also replays requests still pending at
      // the PC (the host answers this subscribe with the unresolved ones).
      await widget.connection.subscribe('remote.approval', sessionId);
      unawaited(_loadModelNames());
      if (!loadHistory) return;
      // includeState is required or the PC omits agentState entirely,
      // which would break the running-mirror restore below.
      final detail = await widget.connection.request(
        'sessions.get',
        {'id': sessionId, 'includeState': true, 'historyWindow': _historyWindow},
      );
      if (!mounted || _sessionId != sessionId) return;
      final offset = historyOrdinalOffset(detail);
      setState(() {
        _lines
          ..clear()
          ..addAll(historyLinesFromDetail(detail, ordinalOffset: offset));
        // Live messages must not reuse history ordinals, or a fresh turn would
        // fold into the last historical group's key. With a partial page the
        // ordinals continue from the session total, not from the page length.
        _liveMessageIndex = historyMessageCount(detail) + offset - 1;
        _oldestOrdinal = offset;
        _previousCursor = historyPreviousCursor(detail);
        _historyExhausted = _previousCursor == null;
        _currentModel = _modelFromDetail(detail);
        // sessions.get already asked the PC for get_state; reuse it instead of
        // firing a second command just to learn the thinking level.
        _thinkingLevel = _thinkingLevelFromDetail(detail) ?? _thinkingLevel;
        _loadingHistory = false;
        // Restore the turn mirror from the runtime snapshot so the
        // steer-vs-prompt choice is correct right after opening the page.
        _turnRunning = turnRunningFromAgentState(detail['agentState']);
        _cwd = _cwdFromDetail(detail) ?? _cwd;
        final rawAgentState = detail['agentState'];
        final rawRuntime = rawAgentState is Map ? rawAgentState['state'] : null;
        if (rawRuntime is Map) {
          _goalState = RemoteGoalState.fromDynamic(rawRuntime['goalState']);
        }
      });
      _applyTurnRunning(_turnRunning);
      unawaited(_loadSlashSkills());
      // agent.running broadcasts changes only and never replays a snapshot on
      // subscribe; reconcile against the authoritative running-session ids so
      // an idle PC cannot leave this page stuck in "turn in progress".
      await _reconcileTurnRunning();
      _snapToBottomAfterLoad();
    } catch (err) {
      setState(() {
        _error = err.toString();
        _loadingHistory = false;
      });
    }
  }

  /// Apply a turn-state change from any source (snapshot restore, running
  /// broadcast, sessions.list reconciliation), keeping the queue bar and its
  /// polling in sync with the mirror.
  void _applyTurnRunning(bool running) {
    if (!mounted) return;
    final wasRunning = _turnRunning;
    final finished = wasRunning && !running;
    setState(() {
      _turnRunning = running;
      // A finished turn settles any tool card whose result never paired in
      // (lost across a reconnect, stale index, ...); otherwise it spins
      // forever over a completed conversation.
      if (finished) settleRunningToolCards(_lines);
      if (!running) {
        _aborting = false;
        _awaitingFirst = false;
        _steeringQueue = const [];
        _followUpQueue = const [];
      }
      if (running) {
        _holdLastTurnOpen = false;
      } else if (finished && !_scrollMagnetEngaged) {
        // Folding the just-finished turn shrinks the transcript and would
        // shift whatever the reader is looking at. Keep it unfolded until
        // they scroll back to the bottom.
        _holdLastTurnOpen = true;
      }
    });
    if (running) {
      _startQueuePolling();
    } else {
      _stopQueuePolling();
      if (finished) unawaited(_refreshGoalState());
      // The finished turn now folds; keep the viewport pinned to the bottom.
      if (finished && !_holdLastTurnOpen) _scrollMagnetOnToggle();
    }
  }

  /// `sessions.list.runningSessionIds` comes from `isRunning()` on the PC
  /// (the same source the home page uses for its running dot). Best-effort:
  /// a failure here must not break the page, the snapshot restore above is
  /// already a reasonable fallback.
  Future<void> _reconcileTurnRunning() async {
    final sessionId = _sessionId;
    if (sessionId == null) return;
    try {
      final result = await widget.connection.request('sessions.list', null);
      final ids = result['runningSessionIds'];
      if (ids is! List) return;
      final running = ids.map((e) => e.toString()).contains(sessionId);
      if (running != _turnRunning) _applyTurnRunning(running);
    } catch (_) {
      // Keep the value restored from the session snapshot.
    }
  }

  Map<String, String>? _modelFromDetail(Map<String, dynamic> detail) {
    final context = detail['context'];
    if (context is Map) {
      for (final key in ['selectedModel', 'model']) {
        final m = context[key];
        if (m is Map && m['provider'] is String && m['modelId'] is String) {
          return {'provider': m['provider'] as String, 'modelId': m['modelId'] as String};
        }
      }
    }
    final agentState = detail['agentState'];
    if (agentState is Map) {
      final m = agentState['model'];
      if (m is Map && m['provider'] is String && m['id'] is String) {
        return {'provider': m['provider'] as String, 'modelId': m['id'] as String};
      }
    }
    return null;
  }

  /// Full model catalog from the PC. `models.preferences.get` already returns
  /// every available model; `enabledModels` is Pi's own scoped-picker filter
  /// and the desktop picker deliberately ignores it (see
  /// projectModelPreferences in model-catalog.ts), so this sheet must not
  /// narrow the list either. Also caches display names for the AppBar chip.
  Future<Map<String, dynamic>> _loadModelNames() async {
    final prefs = await widget.connection.request('models.preferences.get', null);
    final names = <String, String>{};
    final raw = prefs['models'];
    if (raw is List) {
      for (final m in raw) {
        if (m is Map && m['provider'] is String && m['id'] is String && m['name'] is String) {
          names['${m['provider']}/${m['id']}'] = m['name'] as String;
        }
      }
    }
    if (mounted) {
      setState(() {
        _modelNames = names;
        // 缓存整份结果，弹层可以不等网络直接秒开。
        _modelPrefs = prefs;
      });
    }
    return prefs;
  }

  void _scheduleModelRefresh() {
    _modelRefreshDebounce?.cancel();
    _modelRefreshDebounce = Timer(const Duration(milliseconds: 600), () => _refreshCurrentModel());
  }

  /// Re-read only the session's selected model, without rebuilding the
  /// transcript, so scroll position and the draft survive PC-side switches.
  ///
  /// This fires on every `sessions.changed`, i.e. once per message the PC
  /// writes, so it asks for the smallest history the PC will serve: the model
  /// and thinking level come from the whole session path, not from the page.
  Future<void> _refreshCurrentModel() async {
    final sessionId = _sessionId;
    if (!mounted || sessionId == null) return;
    try {
      final detail = await widget.connection.request(
        'sessions.get',
        {
          'id': sessionId,
          'includeState': true,
          'historyWindow': {'maxTurns': 1, 'maxBytes': 32 * 1024},
        },
      );
      if (!mounted || _sessionId != sessionId) return;
      final model = _modelFromDetail(detail);
      if (!mounted || model == null) return;
      setState(() {
        _currentModel = model;
        _thinkingLevel = _thinkingLevelFromDetail(detail) ?? _thinkingLevel;
      });
    } catch (_) {
      // Keep the last known selection; transient relay errors are harmless.
    }
  }

  /// The session's working directory, as the PC reports it. A directory that
  /// has been moved or deleted is still the base for relative paths, so it is
  /// read from either place the PC puts it.
  String? _cwdFromDetail(Map<String, dynamic> detail) {
    final unavailable = detail['unavailableWorkingDirectory'];
    if (unavailable is String && unavailable.trim().isNotEmpty) return unavailable;
    final info = detail['info'];
    if (info is Map) {
      final cwd = info['cwd'];
      if (cwd is String && cwd.trim().isNotEmpty) return cwd;
    }
    return null;
  }

  /// Render one `![alt](target)` of a reply. Only pictures that live on the
  /// PC are shown; a web URL is left as text (the app does not fetch from the
  /// internet on a reply's say-so).
  Widget? _buildMarkdownImage(String alt, String target) {
    final sessionId = _sessionId;
    if (sessionId == null) return null;
    final path = resolveLocalImagePath(target, cwd: _cwd);
    if (path == null) return null;
    return ChatImage(
      // Keyed by path so two references to the same picture share a widget
      // and different pictures never swap places on rebuild.
      key: ValueKey('md-image:$path'),
      ref: ImageRef(LocalFileImage(path)),
      sessionId: sessionId,
      cache: _imageCache,
      alt: alt,
    );
  }

  /// `sessions.get` 的 agentState 就是 PC 的 get_state 快照，档位直接取这里。
  String? _thinkingLevelFromDetail(Map<String, dynamic> detail) {    final agentState = detail['agentState'];
    if (agentState is! Map) return null;
    final state = agentState['state'];
    if (state is! Map) return null;
    final level = state['thinkingLevel'];
    return level is String && level.isNotEmpty ? level : null;
  }

  /// 新任务页还没选过模型时，档位列表按 PC 的默认模型取。
  Map<String, String>? _defaultModelFromPrefs(Map<String, dynamic> prefs) {
    final raw = prefs['defaultModel'];
    if (raw is! Map) return null;
    final provider = raw['provider'];
    final modelId = raw['modelId'];
    if (provider is! String || modelId is! String) return null;
    return {'provider': provider, 'modelId': modelId};
  }

  /// Thinking levels this model accepts, from the levels map the PC now
  /// projects inside `models.preferences.get` (`provider:id`, same shape as
  /// `models.list`). Only models with a real choice get a picker; a
  /// non-reasoning model reports just `off` and hides the section.
  List<String> _levelsForModel(Map<String, dynamic> prefs, Map<String, String>? model) {
    final raw = prefs['thinkingLevels'];
    final m = model;
    if (m == null || raw is! Map) return const [];
    final entry = raw['${m['provider']}:${m['modelId']}'];
    if (entry is! List) return const [];
    final levels = [for (final level in entry) if (level is String) level];
    return levels.length > 1 ? levels : const [];
  }

  /// Read the live thinking level so the picker shows the PC's real value
  /// instead of a stale default. Best-effort: a failure keeps the last value.
  Future<void> _loadThinkingLevel() async {
    final sessionId = _sessionId;
    if (!mounted || sessionId == null) return;
    try {
      final state = await widget.connection.agentCommand(sessionId, {'type': 'get_state'});
      final level = state['thinkingLevel'];
      if (mounted && level is String) setState(() => _thinkingLevel = level);
    } catch (_) {
      // Host not ready / session gone: the next attach retries.
    }
  }

  /// 会话级档位。新任务页还没有会话：先记在本地，ensure_session 之后立刻
  /// 写进会话（与选模型的时序一致），这样新任务也能在发首条消息前定档位。
  Future<void> _setThinkingLevel(String level) async {
    setState(() => _thinkingLevel = level);
    final sessionId = _sessionId;
    if (sessionId == null) return;
    try {
      await widget.connection.agentCommand(sessionId, {'type': 'set_thinking_level', 'level': level});
    } catch (err) {
      final message = err is StateError ? err.message.replaceFirst('Bad state: ', '') : err.toString();
      if (mounted) setState(() => _error = message);
    }
  }

  Future<void> _pickModel() async {
    // 连点两下 chip 会进两次 _pickModel，await 之前两次都能通过，于是弹出
    // 两层弹层。用同步置位的标志把第二下吃掉。
    if (_modelSheetOpen) return;
    _modelSheetOpen = true;
    if (!mounted) {
      _modelSheetOpen = false;
      return;
    }
    // 弹层不等网络：先用缓存的数据秒开，`models.preferences.get` 在后台跑，
    // 回来后原地补进同一层弹层（PC 侧这个调用要重建 services + 查可用性，
    // 走 relay 往返通常是几百毫秒到一两秒，等它再弹就是用户说的“这么慢”）。
    final prefs = ValueNotifier<Map<String, dynamic>?>(_modelPrefs);
    var closed = false;
    unawaited(
      _loadModelNames()
          .then((fresh) {
            if (!closed) prefs.value = fresh;
          })
          .catchError((Object err) {
            if (!closed && mounted) setState(() => _error = err.toString());
          }),
    );
    try {
      await showModalBottomSheet<void>(
        context: context,
        // Scroll-controlled so the sheet may occupy the area above the
        // keyboard the search field opens (see ModelPickerSheet).
        isScrollControlled: true,
        builder: (sheetContext) => ValueListenableBuilder<Map<String, dynamic>?>(
          valueListenable: prefs,
          builder: (context, data, _) => ModelPickerSheet(
            prefs: data,
            current: _currentModel,
            thinkingLevel: _thinkingLevel,
            thinkingLevels: data == null
                ? const []
                : _levelsForModel(data, _currentModel ?? _defaultModelFromPrefs(data)),
            onThinkingLevel: _setThinkingLevel,
            onPick: _setModel,
          ),
        ),
      );
    } catch (err) {
      if (mounted) setState(() => _error = err.toString());
    } finally {
      closed = true;
      prefs.dispose();
      _modelSheetOpen = false;
    }
  }

  Future<void> _setModel(String provider, String modelId, BuildContext sheetContext) async {
    if (_switchingModel) return;
    final sessionId = _sessionId;
    if (sessionId == null) {
      // 新任务还没建会话：不向 PC 发命令，只把这个选择记在本地，首条消息的
      // ensure_session 会带着它一起建会话。
      setState(() {
        _currentModel = {'provider': provider, 'modelId': modelId};
        _newTaskModelExplicit = true;
        _error = null;
      });
      if (sheetContext.mounted) Navigator.of(sheetContext).pop();
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('已选择 $modelId，首条指令发出时生效')));
      return;
    }
    setState(() => _switchingModel = true);
    try {
      await widget.connection.agentCommand(sessionId, {'type': 'set_model', 'provider': provider, 'modelId': modelId});
      if (!mounted) return;
      setState(() {
        _currentModel = {'provider': provider, 'modelId': modelId};
        _error = null;
      });
      if (sheetContext.mounted) Navigator.of(sheetContext).pop();
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('已切换到 $modelId')));
    } catch (err) {
      final message = err is StateError ? err.message.replaceFirst('Bad state: ', '') : err.toString();
      if (sheetContext.mounted) {
        ScaffoldMessenger.of(sheetContext).showSnackBar(
          SnackBar(content: Text(message), backgroundColor: Colors.red.shade700),
        );
      }
    } finally {
      if (mounted) setState(() => _switchingModel = false);
    }
  }

  void _onEvent(RemoteSessionEvent event) {
    if (event.topic == 'sessions.changed') {
      // PC wrote to the session (model switch, new message, rename). Collapse
      // the burst into one lightweight snapshot read.
      _scheduleModelRefresh();
      return;
    }
    if (event.topic == 'remote.approval') {
      final data = Map<String, dynamic>.from(event.data as Map);
      if ((data['sessionId'] as String?) != _sessionId) return;
      final requestId = data['requestId'] as String?;
      if (data['resolved'] == true) {
        // Answered on the PC (or timed out / aborted): drop every card and
        // close the sheet if it is the one showing this request.
        if (requestId != null) _settleRequest(requestId);
        return;
      }
      if (data['method'] == 'ask') {
        if (requestId != null) _enqueueAsk(requestId, data);
        return;
      }
      // A reconnect replays the pending set; never stack the same card twice.
      if (requestId != null && _approvals.any((entry) => entry['requestId'] == requestId)) return;
      setState(() => _approvals.add(data));
      return;
    }
    if (event.topic == 'agent.running') {
      // Turn lifecycle from the PC: refresh running state + queue bar.
      // PC emits a global payload: {type, sessionIds, runningSessionIds}.
      final data = event.data is Map ? event.data as Map : const {};
      final raw = data['runningSessionIds'] ?? data['sessionIds'];
      final ids = raw is List ? raw.map((e) => e.toString()).toSet() : const <String>{};
      final nowRunning = ids.contains(_sessionId);
      if (nowRunning != _turnRunning || nowRunning) _applyTurnRunning(nowRunning);
      return;
    }
    if (event.topic != 'agent.events' || event.key != _sessionId) return;
    final data = event.data;
    if (data is! Map) return;
    final type = data['type'] as String?;
    if (type == 'extension_ui_request' && data['method'] == 'notify') {
      final msg = (data['message'] as String? ?? '').trim();
      if (msg.isNotEmpty) {
        setState(() {
          _awaitingFirst = false;
          _lines.add(ChatLine.text(role: 'system', text: msg, done: true));
        });
        _throttledScroll();
      }
      return;
    }
    if (type == 'message_start') {
      // A new message in the stream: advance the ordinal that process groups
      // use for "N 条消息" and for their stable expansion keys.
      _liveMessageIndex += 1;
    }
    final message = data['message'];
    if (message is! Map) return;
    final role = message['role'] as String?;
    setState(() {
      if (role == 'toolResult') {
        // Tool results pair into their toolCall card (desktop MessageView
        // behavior); unpaired ones become standalone result cards.
        applyToolResult(_lines, _toolIndexByCallId, message, messageIndex: _liveMessageIndex);
        if (message['toolName'] == 'goal_report') {
          unawaited(_refreshGoalState());
        }
        _throttledScroll();
        return;
      }
      final text = extractText(message['content']);
      final content = message['content'];
      switch (type) {
        case 'message_start':
          // Text lines are created on first non-empty content; tool calls are
          // upserted from content blocks below.
          break;
        case 'message_update':
          _applyStreamedMessage(role, content, text, done: false);
          break;
        case 'message_end':
          _applyStreamedMessage(role, content, text, done: true);
          _appendOutcome(message);
          break;
        default:
          break;
      }
    });
    _throttledScroll();
  }

  /// 失败/中止的 assistant 消息没有可渲染内容块，stopReason 以卡片展示
  /// （桌面 AssistantOutcome parity）。没有它，PC 上模型请求失败时手机
  /// 一片空白，看起来像还在处理。
  void _appendOutcome(Map message) {
    final outcome = assistantOutcomeLine(message, messageIndex: _liveMessageIndex);
    if (outcome == null) return;
    _awaitingFirst = false;
    _lines.add(outcome);
  }

  void _applyStreamedMessage(String? role, Object? content, String? text, {required bool done}) {
    final messageIndex = _liveMessageIndex;
    var hasContent = false;
    var imageOrdinal = 0;
    if (content is List) {
      for (final block in content) {
        if (block is! Map) continue;
        if (block['type'] == 'toolCall') {
          hasContent = true;
          upsertToolCard(_lines, _toolIndexByCallId, block, messageIndex: messageIndex);
        } else if (block['type'] == 'thinking') {
          hasContent = true;
          _upsertThinkingLine(role ?? 'assistant', block['thinking'] as String? ?? '', done: done);
        } else if (block['type'] == 'text') {
          final blockText = (block['text'] as String? ?? '').trim();
          if (blockText.isEmpty) continue;
          hasContent = true;
          _upsertTextLine(role ?? 'assistant', blockText, done: done);
        } else if (block['type'] == 'image') {
          // Every update carries the whole message, so the same image would
          // be added once per snapshot. Images are only placed when the
          // message ends, keyed by their position inside it.
          hasContent = true;
          if (done) _upsertImageLine(role ?? 'assistant', block, messageIndex, imageOrdinal);
          imageOrdinal += 1;
        }
      }
    }
    if (!hasContent && text != null && text.trim().isNotEmpty && content is! List) {
      _upsertTextLine(role ?? 'assistant', text.trim(), done: done);
      hasContent = true;
    }
    if (done && role != 'user') {
      for (final line in _lines) {
        if ((line.kind == 'text' || line.kind == 'thinking') && line.role == role) line.done = true;
      }
    }
    if (hasContent && role == 'assistant') _awaitingFirst = false;
    if (role == 'user') {
      _sendingText = null;
      // User images are only added to `_lines` on `done == true`, so keep the
      // optimistic thumbnail until that final snapshot arrives.
      if (done) _sendingImages = const [];
    }
  }

  /// 流式 upsert 的行查找：从尾向前找同 role 同 kind 且未完结的行。
  /// 只看 last 会在 thinking/text 交替的消息里每轮 update 追加新行
  /// （同一条回复渲染 2-3 份的根因）。任何 done 行或不同 role 行都是
  /// 消息边界，停止扫描。
  ChatLine? _findOpenLine(String role, String kind) {
    for (var i = _lines.length - 1; i >= 0; i--) {
      final line = _lines[i];
      if (line.done) return null;
      if (line.role != role) return null;
      if (line.kind == kind) return line;
    }
    return null;
  }

  void _upsertThinkingLine(String role, String chunk, {required bool done}) {
    final open = _findOpenLine(role, 'thinking');
    if (open != null) {
      open.text = chunk;
      open.done = done;
    } else {
      _lines.add(ChatLine.thinking(role: role, text: chunk, done: done, messageIndex: _liveMessageIndex));
    }
  }

  /// Queue polling (PC parity): only while the turn is running, refresh the
  /// steering/follow-up lists from agentState.queuedMessages.
  void _startQueuePolling() {
    _queuePollTimer?.cancel();
    _pollQueueOnce();
    _queuePollTimer = Timer.periodic(const Duration(seconds: 5), (_) => _pollQueueOnce());
  }

  void _stopQueuePolling() {
    _queuePollTimer?.cancel();
    _queuePollTimer = null;
  }

  Future<void> _pollQueueOnce() async {
    final sessionId = _sessionId;
    if (sessionId == null) return;
    try {
      final state = await widget.connection.request('agent.state', {'sessionId': sessionId});
      final agentState = state['state'] is Map ? state['state'] as Map : state;
      final queued = agentState['queuedMessages'];
      if (!mounted) return;
      final steeringList = queued is Map ? queued['steering'] : null;
      final followUpList = queued is Map ? queued['followUp'] : null;
      final nextGoal = RemoteGoalState.fromDynamic(agentState['goalState']);
      setState(() {
        if (nextGoal != null || agentState.containsKey('goalState')) {
          _goalState = nextGoal;
        }
        _steeringQueue = [
          if (steeringList is List)
            for (final s in steeringList)
              if (s != null) s.toString(),
        ];
        _followUpQueue = [
          if (followUpList is List)
            for (final s in followUpList)
              if (s != null) s.toString(),
        ];
      });
    } catch (_) {
      // Transient (host restart etc.); the next tick retries.
    }
  }

  Future<void> _refreshGoalState() async {
    final sessionId = _sessionId;
    if (sessionId == null || !widget.connection.isReady) return;
    try {
      final state = await widget.connection.request('agent.state', {'sessionId': sessionId});
      final agentState = state['state'] is Map ? state['state'] as Map : state;
      if (!mounted) return;
      final nextGoal = RemoteGoalState.fromDynamic(agentState['goalState']);
      setState(() {
        if (nextGoal != null || agentState.containsKey('goalState')) {
          _goalState = nextGoal;
        }
      });
    } catch (_) {
      // Best-effort sync of goal state.
    }
  }

  Future<void> _resolveGoal(String action, {String? feedback}) async {
    final sessionId = _sessionId;
    if (sessionId == null) return;
    try {
      await widget.connection.agentCommand(sessionId, {
        'type': 'goal_resolve',
        'action': action,
        if (feedback != null && feedback.trim().isNotEmpty) 'feedback': feedback.trim(),
      });
      if (!mounted) return;
      if (action == 'reject' || action == 'extend') {
        setState(() => _awaitingFirst = true);
      }
      await _refreshGoalState();
    } catch (err) {
      if (mounted) setState(() => _error = err.toString());
    }
  }

  Future<void> _clearQueue() async {
    final sessionId = _sessionId;
    if (_clearingQueue || sessionId == null) return;
    setState(() => _clearingQueue = true);
    try {
      final result = await widget.connection.agentCommand(sessionId, {'type': 'clear_queue'});
      final steeringList = result['steering'];
      final followUpList = result['followUp'];
      if (!mounted) return;
      setState(() {
        _steeringQueue = [
          if (steeringList is List)
            for (final s in steeringList)
              if (s != null) s.toString(),
        ];
        _followUpQueue = [
          if (followUpList is List)
            for (final s in followUpList)
              if (s != null) s.toString(),
        ];
        _clearingQueue = false;
      });
    } catch (err) {
      if (mounted) {
        setState(() {
          _error = err.toString();
          _clearingQueue = false;
        });
      }
    }
  }

  Future<void> _loadSlashSkills() async {
    if (_slashSkillsLoaded || _slashSkillsLoading || !widget.connection.isReady) {
      return;
    }
    final cwd = _cwd ?? widget.newTaskCwd;
    if (cwd == null || cwd.isEmpty) return;
    _slashSkillsLoading = true;
    try {
      final result = await widget.connection.request('skills.list', {'cwd': cwd});
      final skills = result['skills'];
      if (!mounted) return;
      final existingNames = {for (final item in _slashItems) item['name'] ?? ''};
      final added = <Map<String, String>>[];
      if (skills is List) {
        for (final s in skills) {
          if (s is! Map) continue;
          final rawName = (s['name'] as String? ?? '').replaceFirst('/', '').trim();
          if (rawName.isEmpty) continue;
          final cmdName = rawName.startsWith('skill:') ? rawName : 'skill:$rawName';
          if (existingNames.add(cmdName)) {
            added.add({
              'name': cmdName,
              'desc': (s['description'] as String? ?? '').trim(),
              'source': '技能',
            });
          }
        }
      }
      setState(() {
        _slashSkillsLoaded = true;
        _slashSkillsLoading = false;
        if (added.isNotEmpty) {
          _slashItems = [..._slashItems, ...added];
        }
      });
    } catch (_) {
      // 技能目录暂不可用（如离线/无 cwd）时保留下次重试机会，内置与扩展命令仍可用。
      _slashSkillsLoading = false;
    }
  }

  /// "/" 命令面板：首字符输入 "/" 且未含空白时展示内置、扩展与 PC 端技能列表。
  void _onPromptChanged(String text) {
    final slashActive = text.startsWith('/') && !text.substring(1).contains(RegExp(r'\s'));
    if (slashActive) {
      if (!_slashOpen) {
        _slashOpen = true;
        unawaited(_loadSlashSkills());
      }
      setState(() {});
    } else if (_slashOpen) {
      setState(() => _slashOpen = false);
    }
  }

  List<Map<String, String>> _filteredSlashItems() {
    final query = _promptController.text.startsWith('/')
        ? _promptController.text.substring(1).trim().toLowerCase()
        : '';
    if (query.isEmpty) return _slashItems;
    return _slashItems
        .where((item) =>
            item['name']!.toLowerCase().contains(query) || item['desc']!.toLowerCase().contains(query))
        .toList();
  }

  List<Widget> _buildSlashPopupChildren() {
    final filtered = _filteredSlashItems();
    if (filtered.isEmpty) {
      return const [
        Padding(
          padding: EdgeInsets.all(14),
          child: Text(
            '没有匹配的命令',
            style: TextStyle(fontSize: 12, color: AppColors.textMuted),
          ),
        ),
      ];
    }
    const sources = ['内置', '扩展', '技能'];
    final children = <Widget>[];
    for (final source in sources) {
      final groupItems = filtered.where((item) => item['source'] == source).toList();
      if (groupItems.isEmpty) continue;
      children.add(
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 8, 14, 2),
          child: Row(
            children: [
              Text(
                source,
                style: const TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                  color: AppColors.textMuted,
                ),
              ),
              const SizedBox(width: 6),
              Text(
                '${groupItems.length}',
                style: const TextStyle(
                  fontSize: 10.5,
                  fontFamily: 'monospace',
                  color: AppColors.textMuted,
                ),
              ),
            ],
          ),
        ),
      );
      for (final item in groupItems) {
        final name = item['name'] ?? '';
        final desc = item['desc'] ?? '';
        children.add(
          ListTile(
            dense: true,
            visualDensity: const VisualDensity(vertical: -2),
            leading: Icon(
              source == '技能'
                  ? Icons.extension_outlined
                  : (source == '扩展'
                      ? Icons.auto_awesome_outlined
                      : Icons.build_circle_outlined),
              size: 16,
              color: AppColors.textSecondary,
            ),
            title: Text(
              '/$name',
              style: const TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.bold,
                fontFamily: 'monospace',
              ),
            ),
            subtitle: desc.isEmpty
                ? null
                : Text(
                    desc,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 11),
                  ),
            onTap: () => _applySlashCommand(name),
          ),
        );
      }
    }
    return children;
  }

  void _applySlashCommand(String name) {
    _promptController.text = '/$name ';
    _promptController.selection = TextSelection.fromPosition(
      TextPosition(offset: _promptController.text.length),
    );
    setState(() => _slashOpen = false);
  }

  void _upsertTextLine(String role, String blockText, {required bool done}) {
    final open = _findOpenLine(role, 'text');
    if (open != null) {
      open.text = blockText;
      open.done = done;
    } else {
      _lines.add(ChatLine.text(role: role, text: blockText, done: done, messageIndex: _liveMessageIndex));
    }
  }

  /// Place one image of the live message, identified by its position in that
  /// message so a replayed `message_end` replaces rather than duplicates it.
  /// Blocks that cannot be shown (url-only, non-raster) are skipped.
  void _upsertImageLine(String role, Map<dynamic, dynamic> block, int messageIndex, int ordinal) {
    final parsed = parseImageBlock(block);
    if (parsed == null) return;
    for (final line in _lines) {
      if (line.kind == 'image' && line.messageIndex == messageIndex && line.imageOrdinal == ordinal) {
        line.image = ImageRef(parsed);
        return;
      }
    }
    _lines.add(
      ChatLine.image(
        image: ImageRef(parsed),
        role: role,
        messageIndex: messageIndex,
        imageOrdinal: ordinal,
      ),
    );
  }

  int _mountSnapGeneration = 0;

  /// After history lands, keep snapping to the bottom until the list's real
  /// height settles. A single jumpTo is not enough: ListView.builder reports
  /// an estimated maxScrollExtent until the tail items are laid out, and
  /// the loading spinner means the list is not even in the tree when the
  /// history arrives. Mirrors the desktop mount snap window: re-snap per
  /// frame while the extent keeps changing, stop once stable, and yield
  /// immediately when the user scrolls away (magnet disengaged).
  void _snapToBottomAfterLoad() {
    final generation = ++_mountSnapGeneration;
    // The window only expires after the extent has been quiet for a while:
    // every observed change pushes the deadline out. Exiting on a few
    // stable frames is wrong here — the estimated extent plateaus at 0 (or
    // at a stale average) while the first items are still laying out, and
    // slow images grow the tail seconds later.
    var deadline = DateTime.now().add(const Duration(milliseconds: 2500));
    var lastExtent = -1.0;
    void frame() {
      if (!mounted || generation != _mountSnapGeneration) return;
      if (!_scrollMagnetEngaged) return;
      // Keep the programmatic-scroll guard rolled forward for the whole
      // window: ListView revises its estimated extent (sometimes seconds
      // later, with a springy clamp) and the resulting negative deltas must
      // not read as a user fling. A real upward gesture still disengages
      // via UserScrollNotification above.
      _markProgrammaticScroll();
      final now = DateTime.now();
      if (now.isAfter(deadline)) return;
      if (_scrollController.hasClients) {
        final position = _scrollController.position;
        final extent = position.maxScrollExtent;
        if (extent != lastExtent) {
          lastExtent = extent;
          deadline = now.add(const Duration(milliseconds: 900));
        }
        if (position.pixels < extent - 0.5) _jumpToBottom();
      }
      WidgetsBinding.instance.addPostFrameCallback((_) => frame());
    }

    WidgetsBinding.instance.addPostFrameCallback((_) => frame());
  }

  DateTime _programmaticScrollUntil = DateTime.fromMillisecondsSinceEpoch(0);

  /// True between a finger drag start and its scroll end (fling included).
  /// The delta fallback below must only read deltas from a real user
  /// scroll: extent-revision springs after our own jumps produce the same
  /// negative deltas with no drag behind them.
  bool _userScrollActive = false;

  /// Every programmatic jump marks an ignore window: the resulting
  /// ScrollUpdateNotifications (and the position clamp when ListView
  /// revises its estimated extent downward after a jump) look exactly like
  /// a fast upward fling in the delta fallback below, and must not be
  /// mistaken for the user scrolling away.
  void _markProgrammaticScroll() {
    _programmaticScrollUntil = DateTime.now().add(const Duration(milliseconds: 700));
  }

  void _jumpToBottom() {
    if (!_scrollController.hasClients) return;
    _markProgrammaticScroll();
    _scrollController.jumpTo(_scrollController.position.maxScrollExtent);
    _syncAwayFromBottom();
  }

  void _throttledScroll() {
    if (_pendingRender) return;
    _pendingRender = true;
    _renderThrottle = Timer(const Duration(milliseconds: 50), () {
      _pendingRender = false;
      if (!_scrollController.hasClients) return;
      // 磁吸脱开时不跟随流式输出——展开思考过程/工具卡后用户才能停在
      // 原地查看，收起按钮不再被流式滚底拽出视口。
      if (!_scrollMagnetEngaged) {
        _syncAwayFromBottom();
        return;
      }
      _jumpToBottom();
    });
  }

  /// 依据当前滚动位置更新"离底"标记（驱动悬浮回底按钮）。磁吸吸附中
  /// 恒为 false（jumpTo 之后必然在底部）。
  void _syncAwayFromBottom() {
    final position = _scrollController.position;
    final away = !isNearChatBottom(maxScrollExtent: position.maxScrollExtent, offset: position.pixels);
    if (away != _awayFromBottom) setState(() => _awayFromBottom = away);
  }

  /// 用户滚动手势（ScrollNotification 的 drag/scroll 只来自触摸，jumpTo
  /// 不产生）：上滚立即脱开磁吸；下滚回到 96px 内重新吸附。
  bool _onScrollNotification(ScrollNotification notification) {
    if (notification.depth != 0) return false;
    if (notification.metrics.axis != Axis.vertical) return false;
    if (notification is ScrollStartNotification && notification.dragDetails != null) {
      _userScrollActive = true;
    } else if (notification is ScrollEndNotification) {
      _userScrollActive = false;
    }
    if (notification is UserScrollNotification) {
      final direction = notification.direction;
      // Flutter's forward is the negative-offset direction: for a vertical
      // list that is toward the top (finger dragging down, revealing older
      // history) — that is the scroll-away gesture. Reverse is toward the
      // bottom (finger pushing up), which may reattach at the bottom.
      if (direction == ScrollDirection.forward) {
        if (_scrollMagnetEngaged) setState(() => _scrollMagnetEngaged = false);
        _syncAwayFromBottom();
      } else if (direction == ScrollDirection.reverse) {
        _maybeReattachMagnet(notification.metrics);
      }
      return false;
    }
    if (notification is ScrollMetricsNotification) {
      // Content grew/shrank after the mount snap window closed (a slow
      // image finishing, markdown settling): while the magnet is engaged
      // the viewport belongs at the bottom, so re-pin it. The older-page
      // anchor owns the position while a prepend is in flight.
      if (_scrollMagnetEngaged && !_loadingOlder && _scrollController.hasClients) {
        final position = _scrollController.position;
        if (position.pixels < position.maxScrollExtent - 0.5) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (!mounted || !_scrollMagnetEngaged || !_scrollController.hasClients) return;
            final p = _scrollController.position;
            if (p.pixels < p.maxScrollExtent - 0.5) _jumpToBottom();
          });
        }
      }
      return false;
    }
    if (notification is ScrollUpdateNotification) {
      // Reaching for the top of a truncated history loads the page before it.
      // The prepended page grows the list upward, so this does not fire again
      // until the reader scrolls up once more.
      if (notification.metrics.pixels < _olderPageTriggerPx && !_olderLoadFailed) _loadOlder();
      // Our own jumps (and ListView clamping the offset after revising its
      // estimated extent down) produce large deltas that are not the user
      // flinging upward; the delta fallback must ignore them, and only
      // ever applies to deltas from a real user scroll.
      if (!_userScrollActive || DateTime.now().isBefore(_programmaticScrollUntil)) return false;
      final delta = notification.scrollDelta;
      if (delta == null) return false;
      // 惯性滚动（fling）阶段 UserScrollNotification 不再更新，用位移兜底。
      if (delta < -userScrollMinPx) {
        if (_scrollMagnetEngaged) setState(() => _scrollMagnetEngaged = false);
        _syncAwayFromBottom();
      } else if (delta > userScrollMinPx) {
        _maybeReattachMagnet(notification.metrics);
      }
      return false;
    }
    return false;
  }

  void _maybeReattachMagnet(ScrollMetrics metrics) {
    final near = isNearChatBottom(maxScrollExtent: metrics.maxScrollExtent, offset: metrics.pixels);
    if (near != _awayFromBottom) setState(() => _awayFromBottom = !near);
    if (near && !_scrollMagnetEngaged) setState(() => _scrollMagnetEngaged = true);
    if (near && _holdLastTurnOpen) {
      // Back at the bottom: now it is safe to fold the finished turn.
      setState(() => _holdLastTurnOpen = false);
      _scrollMagnetOnToggle();
    }
  }

  /// 悬浮"回到底部"：跳到底并重新吸附，后续流式输出继续跟随。
  void _scrollToBottomAndReattach() {
    if (!_scrollController.hasClients) return;
    setState(() => _scrollMagnetEngaged = true);
    _jumpToBottom();
    _syncAwayFromBottom();
  }

  /// Load the page before the oldest loaded one and prepend it, keeping the
  /// reader on the same message. The older page's ordinals precede the current
  /// ones, so every existing line shifts by the number of prepended messages.
  Future<void> _loadOlder() async {
    final cursor = _previousCursor;
    final sessionId = _sessionId;
    if (cursor == null || sessionId == null || _loadingOlder) return;
    if (_scrollController.hasClients) _maxScrollBeforePrepend = _scrollController.position.maxScrollExtent;
    setState(() => _loadingOlder = true);
    try {
      final response = await widget.connection.request('sessions.contextPage', {
        'id': sessionId,
        'cursor': cursor,
        ..._historyWindow,
      });
      if (!mounted || _sessionId != sessionId) return;
      // sessions.contextPage answers {context: PagedContextInfo}; the history
      // helpers read the sessions.get shape, which wraps it in a detail.
      final rawContext = response['context'];
      final Map<String, dynamic>? contextPage =
          rawContext is Map ? Map<String, dynamic>.from(rawContext) : null;
      final pageDetail = contextPage == null ? null : <String, dynamic>{'context': contextPage};
      final olderCount = pageDetail == null ? 0 : historyMessageCount(pageDetail);
      final nextCursor = pageDetail == null ? null : historyPreviousCursor(pageDetail);
      final ordinals = olderPageOrdinals(oldestOrdinal: _oldestOrdinal, pageLength: olderCount);
      final older = pageDetail == null
          ? const <ChatLine>[]
          : historyLinesFromDetail(pageDetail, ordinalOffset: ordinals.offset);
      setState(() {
        _lines.insertAll(0, older);
        // Live tool-card indices pointed into the pre-prepend list; shift
        // them so results arriving later still pair into their own cards.
        shiftToolCardIndices(_toolIndexByCallId, older.length);
        _oldestOrdinal = ordinals.oldest;
        _previousCursor = nextCursor;
        _historyExhausted = nextCursor == null;
        _olderLoadFailed = false;
      });
      // Keep the viewport on the same message: everything moved down by the
      // height the prepended lines added. Only the offset moves; the magnet
      // state is the reader's, and they were scrolled away from the bottom.
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !_scrollController.hasClients) return;
        final jump = _scrollController.position.maxScrollExtent - _maxScrollBeforePrepend;
        if (jump > 0) {
          _markProgrammaticScroll();
          _scrollController.jumpTo(_scrollController.offset + jump);
        }
        _syncAwayFromBottom();
      });
    } on RpcException catch (error) {
      if (!mounted || _sessionId != sessionId) return;
      setState(() {
        if (error.code == 'STALE_CURSOR') {
          // The session was compacted or forked under the cursor: older pages
          // can no longer be addressed. The transcript already shows the
          // newest state, so stop quietly.
          _historyExhausted = true;
          _previousCursor = null;
          _olderLoadFailed = false;
        } else {
          // Anything else (a timeout, a relay hiccup) is worth another try:
          // keep the cursor and let the reader tap again.
          _olderLoadFailed = true;
        }
      });
    } catch (_) {
      // A transport failure (timeout, link dropped) is equally transient.
      if (mounted && _sessionId == sessionId) setState(() => _olderLoadFailed = true);
    } finally {
      if (mounted) setState(() => _loadingOlder = false);
    }
  }

  /// 展开/收起思考过程与工具卡后的磁吸协同（对齐桌面端行为）：
  /// - 吸附中 + 展开：内容立即变高，直接跟随到底（新内容可视）。
  /// - 脱开中 + 收起：原地不动——用户正在看的位置不能被跳走，否则
  ///   "收起"按钮会瞬间移位点不到（本任务修复的原始症状）。
  void _scrollMagnetOnToggle() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scrollController.hasClients) return;
      if (_scrollMagnetEngaged) _jumpToBottom();
      _syncAwayFromBottom();
    });
  }

  Future<void> _respondUiCard(Map<String, dynamic> req, Map<String, dynamic> body) async {
    final requestId = req['requestId'] as String?;
    if (requestId == null) return;
    setState(() => _approvals.remove(req));
    await _sendUiResponse(requestId, body);
    if (req['method'] == 'editor') {
      unawaited(_refreshGoalState());
    }
  }

  /// Flat extension_ui_response body — the Host's ExtensionUiResponse shape.
  Future<void> _sendUiResponse(String requestId, Map<String, dynamic> body) async {
    final sessionId = _sessionId;
    if (sessionId == null) return;
    try {
      await widget.connection.agentCommand(sessionId, {
        'type': 'extension_ui_response',
        'id': requestId,
        ...body,
      });
    } catch (err) {
      if (mounted) setState(() => _error = err.toString());
    }
  }

  void _enqueueAsk(String requestId, Map<String, dynamic> data) {
    if (_asks.containsKey(requestId)) return;
    _asks[requestId] = data;
    unawaited(_openNextAsk());
  }

  /// Drops every card for a request and closes the sheet showing it.
  void _settleRequest(String requestId) {
    if (!mounted) return;
    setState(() {
      _approvals.removeWhere((entry) => entry['requestId'] == requestId);
      _asks.remove(requestId);
    });
    if (_activeAskId == requestId) _askResolvedElsewhere?.value = true;
  }

  /// Shows the oldest pending ask; asks are sequential, so one sheet at a time.
  Future<void> _openNextAsk() async {
    if (!mounted || _askSheetOpen || _asks.isEmpty) return;
    final entry = _asks.entries.first;
    final questions = parseAskQuestions(entry.value['questions']);
    if (questions == null) {
      _asks.remove(entry.key);
      await _sendUiResponse(entry.key, {'cancelled': true});
      return _openNextAsk();
    }
    _askSheetOpen = true;
    _activeAskId = entry.key;
    final resolved = ValueNotifier<bool>(false);
    _askResolvedElsewhere = resolved;
    List<Map<String, dynamic>>? answers;
    try {
      answers = await showAskSheet(
        context: context,
        questions: questions,
        resolvedElsewhere: resolved,
      );
    } finally {
      final settledElsewhere = resolved.value;
      _askSheetOpen = false;
      _activeAskId = null;
      _askResolvedElsewhere = null;
      resolved.dispose();
      _asks.remove(entry.key);
      if (!settledElsewhere) {
        await _sendUiResponse(entry.key, answers == null ? {'cancelled': true} : {'answers': answers});
      }
    }
    if (mounted) unawaited(_openNextAsk());
  }

  Future<void> _openImageSourceSheet() async {
    if (!widget.connection.isReady || _pickingImages) return;
    if (_pendingImages.length >= maxAttachedImages) {
      setState(() => _error = '每次最多发送 $maxAttachedImages 张图片');
      return;
    }
    final source = await showModalBottomSheet<ImagePickSource>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              key: const Key('attach-source-gallery'),
              leading: const Icon(Icons.photo_library_outlined),
              title: const Text('从相册选择'),
              onTap: () => Navigator.of(sheetContext).pop(ImagePickSource.gallery),
            ),
            ListTile(
              key: const Key('attach-source-camera'),
              leading: const Icon(Icons.photo_camera_outlined),
              title: const Text('拍照'),
              onTap: () => Navigator.of(sheetContext).pop(ImagePickSource.camera),
            ),
          ],
        ),
      ),
    );
    if (!mounted || source == null) return;
    await _pickImagesFrom(source);
  }

  Future<void> _pickImagesFrom(ImagePickSource source) async {
    if (_pickingImages) return;
    setState(() => _pickingImages = true);
    try {
      final picker = widget.pickImages ?? defaultPickImages;
      final remaining = maxAttachedImages - _pendingImages.length;
      if (remaining <= 0) {
        if (mounted) setState(() => _error = '每次最多发送 $maxAttachedImages 张图片');
        return;
      }
      final picked = await picker(source, remainingSlots: remaining);
      if (!mounted || picked.isEmpty) return;
      final selection = selectAttachedImages(_pendingImages, picked);
      final rejection = selection.describeRejection();
      setState(() {
        _pendingImages.addAll(selection.accepted);
        if (rejection != null) {
          _error = rejection;
        } else if (selection.accepted.isNotEmpty) {
          _error = null;
        }
      });
    } catch (err) {
      if (mounted) setState(() => _error = '选择图片失败：$err');
    } finally {
      if (mounted) setState(() => _pickingImages = false);
    }
  }

  void _removePendingImage(int index) {
    if (index < 0 || index >= _pendingImages.length) return;
    setState(() {
      _pendingImages.removeAt(index);
      _error = null;
    });
  }

  Future<void> _send() async {
    final text = _promptController.text.trim();
    final images = List<AttachedImage>.from(_pendingImages);
    if (text.isEmpty && images.isEmpty) return;
    if (text == '/goal' && images.isEmpty) {
      setState(() => _error = '请输入目标内容，例如：/goal 修复样式并补充测试');
      _promptController.text = '/goal ';
      _promptController.selection = TextSelection.collapsed(
        offset: _promptController.text.length,
      );
      return;
    }
    if (text == '/mcp' && images.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('请在电脑端「设置」中管理 MCP 服务')),
      );
      _promptController.clear();
      setState(() => _slashOpen = false);
      return;
    }
    // Optimistic feedback immediately (the stream mirrors the user message
    // back later; until then these pending items + loading row show).
    setState(() {
      _error = null;
      _slashOpen = false;
      _sendingText = text.isEmpty ? null : text;
      _sendingImages = images;
      _pendingImages.clear();
      _awaitingFirst = true;
    });
    _promptController.clear();
    _throttledScroll();
    try {
      var sessionId = await _ensureSession();
      if (sessionId == null) throw StateError('agent.new 未返回 sessionId');
      // PC parity: while a turn is running, Enter steers (queued into the
      // current turn); when idle the message starts a fresh turn.
      final type = _turnRunning ? 'steer' : 'prompt';
      await widget.connection.agentCommand(sessionId, {
        'type': type,
        'message': text,
        if (images.isNotEmpty) 'images': [for (final img in images) img.toWireBlock()],
      });
      // 会话刚建出来时还没有快照可读，发完首条消息再补一次档位。
      if (_thinkingLevel == null) unawaited(_loadThinkingLevel());
    } catch (err) {
      if (!mounted) return;
      if (text.isNotEmpty && _promptController.text.isEmpty) {
        _promptController.text = text;
        _promptController.selection = TextSelection.collapsed(offset: text.length);
      }
      setState(() {
        if (images.isNotEmpty) {
          final merged = [...images, ..._pendingImages];
          _pendingImages
            ..clear()
            ..addAll(merged.take(maxAttachedImages));
        }
        _sendingText = null;
        _sendingImages = const [];
        _awaitingFirst = false;
        _error = err.toString();
      });
    }
  }

  /// 新任务页到首条消息之间：按桌面端顺序先 ensure_session（只建会话、
  /// 不发回合），再把这句 prompt 交给 agent.command。已有会话直接返回。
  Future<String?> _ensureSession() async {
    final existing = _sessionId;
    if (existing != null) return existing;
    final cwd = widget.newTaskCwd;
    if (cwd == null) throw StateError('新建任务缺少项目目录');
    final model = _currentModel;
    final created = await widget.connection.request('agent.new', {
      'cwd': cwd,
      'type': 'ensure_session',
      if (model != null) ...{
        'provider': model['provider'],
        'modelId': model['modelId'],
        'modelSelectionExplicit': widget.newTaskModel != null || _newTaskModelExplicit,
      },
    });
    final sessionId = created['sessionId'] as String?;
    if (sessionId == null || sessionId.isEmpty) return null;
    _sessionId = sessionId;
    widget.onSessionCreated?.call(sessionId);
    // 刚建的会话磁盘上还没有文件（pi 在第一条消息后才落盘），这里不能走
    // sessions.get 读历史，只订阅事件流即可。
    await _attach(sessionId, loadHistory: false);
    // 新任务页上选过的档位要赶在首条 prompt 之前落到这个新会话里，否则
    // 用户的选择会静默丢失（ensure_session 不支持带档位）。
    final level = _thinkingLevel;
    if (level != null) {
      try {
        await widget.connection.agentCommand(sessionId, {'type': 'set_thinking_level', 'level': level});
      } catch (_) {
        // 档位写不进去不该拦住用户的首条消息。
      }
    }
    return sessionId;
  }

  Future<void> _abort() async {
    final sessionId = _sessionId;
    if (sessionId == null || _aborting) return;
    setState(() => _aborting = true);
    try {
      await widget.connection.agentCommand(sessionId, {'type': 'abort'});
      if (!mounted) return;
      setState(() {
        _awaitingFirst = false;
        _lines.add(ChatLine.text(role: 'system', text: '— 已发送中止 —', done: true));
      });
    } catch (err) {
      if (mounted) setState(() => _error = err.toString());
    } finally {
      if (mounted) setState(() => _aborting = false);
    }
  }

  @override
  void dispose() {
    _renderThrottle?.cancel();
    _stopQueuePolling();
    _modelRefreshDebounce?.cancel();
    _events?.cancel();
    final sessionId = _sessionId;
    if (sessionId != null) {
      widget.connection.unsubscribe('agent.events', sessionId);
      widget.connection.unsubscribe('agent.running', sessionId);
      widget.connection.unsubscribe('sessions.changed', sessionId);
      widget.connection.unsubscribe('remote.approval', sessionId);
    }
    WidgetsBinding.instance.removeObserver(this);
    _promptController.dispose();
    _scrollController.dispose();
    super.dispose();
  }

  /// Leading list row: nothing once the whole history is loaded, a spinner
  /// while an older page is in flight, and a tap target otherwise. The tap is
  /// the fallback for a page too short to scroll, which would otherwise never
  /// reach the scroll trigger.
  Widget _buildOlderHistoryRow(BuildContext context) {
    if (_historyExhausted && !_loadingOlder) return const SizedBox(width: double.infinity);
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Center(
        child: _loadingOlder
            ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 1.8))
            : TextButton.icon(
                onPressed: _loadOlder,
                icon: Icon(_olderLoadFailed ? Icons.refresh : Icons.history, size: 16),
                label: Text(
                  _olderLoadFailed ? '加载失败，点击重试' : '加载更早的消息',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
      ),
    );
  }

  Widget _buildLine(BuildContext context, ChatLine line) {
    final bubbleMaxWidth = (MediaQuery.sizeOf(context).width * 0.84).clamp(240.0, 420.0);
    // Process cards share the assistant bubble's column width instead of
    // stretching edge to edge, so the transcript reads as one column.
    Widget constrainCard(Widget child) => Align(
          alignment: Alignment.centerLeft,
          child: ConstrainedBox(
            constraints: BoxConstraints(maxWidth: bubbleMaxWidth),
            child: child,
          ),
        );
    if (line.kind == 'tool') {
      final callId = line.toolCallId ?? '';
      return constrainCard(_ToolCard(
        line: line,
        expanded: _expandedTools.contains(callId),
        imageCache: _imageCache,
        sessionId: _sessionId,
        onToggle: () => setState(() {
          if (!_expandedTools.remove(callId)) _expandedTools.add(callId);
          // 展开/收起不是"看历史"手势：磁吸状态保持不变，收起后不跳。
          _scrollMagnetOnToggle();
        }),
      ));
    }
    if (line.kind == 'thinking') {
      final thinkingId = 'think-${_lines.indexOf(line)}';
      return constrainCard(_ThinkingCard(
        line: line,
        expanded: _expandedThinking.contains(thinkingId),
        onToggle: () => setState(() {
          if (!_expandedThinking.remove(thinkingId)) _expandedThinking.add(thinkingId);
          _scrollMagnetOnToggle();
        }),
      ));
    }
    if (line.kind == 'image') {
      final image = line.image;
      final sessionId = _sessionId;
      // An image with no session to load from cannot be resolved; this only
      // happens for a new-task page before its first message, which has no
      // transcript yet.
      if (image == null || sessionId == null) return const SizedBox.shrink();
      return Align(
        alignment: line.role == 'user' ? Alignment.centerRight : Alignment.centerLeft,
        child: ChatImage(ref: image, sessionId: sessionId, cache: _imageCache),
      );
    }
    if (line.kind == 'outcome') {
      return constrainCard(_OutcomeCard(line: line));
    }
    final isUser = line.role == 'user';
    final baseStyle = TextStyle(
      fontSize: 13.5,
      height: 1.45,
      fontStyle: line.done ? FontStyle.normal : FontStyle.italic,
      color: AppColors.textPrimary,
    );
    final bodyText = line.text.isEmpty && !line.done ? '…' : line.text;
    return Align(
      alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
      child: GestureDetector(
        onLongPress: line.text.trim().isEmpty
            ? null
            : () {
                Clipboard.setData(ClipboardData(text: line.text));
                ScaffoldMessenger.of(context).showSnackBar(
                  const SnackBar(content: Text('已复制消息内容')),
                );
              },
        child: Container(
          margin: const EdgeInsets.symmetric(vertical: 4),
          padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 9),
          constraints: BoxConstraints(maxWidth: bubbleMaxWidth),
          decoration: BoxDecoration(
            color: isUser ? AppColors.brandSoft : AppColors.surface,
            border: Border.all(
              color: isUser ? AppColors.brandBorder.withValues(alpha: 0.7) : AppColors.border,
            ),
            borderRadius: BorderRadius.only(
              topLeft: const Radius.circular(16),
              topRight: const Radius.circular(16),
              bottomLeft: Radius.circular(isUser ? 16 : 4),
              bottomRight: Radius.circular(isUser ? 4 : 16),
            ),
            boxShadow: isUser
                ? null
                : const [BoxShadow(color: Color(0x06000000), blurRadius: 6, offset: Offset(0, 1))],
          ),
          child: isUser
              ? Text(bodyText, style: baseStyle)
              : MarkdownText(
                  data: bodyText,
                  baseStyle: baseStyle,
                  buildImage: _buildMarkdownImage,
                ),
        ),
      ),
    );
  }

  Widget _buildProcessGroup(BuildContext context, ProcessGroupEntry group) {
    return _ProcessGroupCard(
      messageCount: group.messageCount,
      toolCallCount: group.toolCallCount,
      expanded: _expandedProcessGroups.contains(group.key),
      onToggle: () => setState(() {
        if (!_expandedProcessGroups.remove(group.key)) _expandedProcessGroups.add(group.key);
        _scrollMagnetOnToggle();
      }),
      children: [for (final line in group.processLines) _buildLine(context, line)],
    );
  }

  @override
  Widget build(BuildContext context) {
    final ready = widget.connection.isReady;
    // Fold each completed turn's process into one collapsed row; the turn that
    // is still streaming (or held open for a reader scrolled away) stays flat.
    final entries = buildTranscriptEntries(_lines, liveTail: _turnRunning || _holdLastTurnOpen);
    final subtitle = widget.subtitle;
    return Scaffold(
      appBar: AppBar(
        leading: widget.onOpenDrawer == null
            ? null
            : IconButton(
                tooltip: '打开工作区侧栏',
                icon: const Icon(Icons.menu_rounded),
                onPressed: widget.onOpenDrawer,
              ),
        title: subtitle == null
            ? Text(widget.title, overflow: TextOverflow.ellipsis)
            : InkWell(
                onTap: widget.onSubtitleTap,
                borderRadius: BorderRadius.circular(8),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 2),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        widget.title,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.w600,
                          color: AppColors.textPrimary,
                        ),
                      ),
                      Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          const Icon(
                            Icons.computer_rounded,
                            size: 12,
                            color: AppColors.textMuted,
                          ),
                          const SizedBox(width: 4),
                          Flexible(
                            child: Text(
                              subtitle,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 11.5,
                                fontWeight: FontWeight.w400,
                                color: AppColors.textMuted,
                              ),
                            ),
                          ),
                          if (widget.onSubtitleTap != null) ...[
                            const SizedBox(width: 2),
                            const Icon(
                              Icons.chevron_right_rounded,
                              size: 14,
                              color: AppColors.textMuted,
                            ),
                          ],
                        ],
                      ),
                    ],
                  ),
                ),
              ),
        actions: widget.headerActions,
      ),
      body: Column(
        children: [
          if (_error != null)
            ErrorBanner(
              message: _error!,
              margin: const EdgeInsets.fromLTRB(12, 6, 12, 2),
            ),
          for (final approval in _approvals)
            ExtensionUiCard(
              key: ValueKey(approval['requestId'] ?? approval),
              request: approval,
              onRespond: _respondUiCard,
            ),
          if (_goalState != null && _goalState!.statusKey != _dismissedGoalKey)
            GoalPanel(
              state: _goalState!,
              onAction: (action, {feedback}) => _resolveGoal(action, feedback: feedback),
              onDismiss: () => setState(() => _dismissedGoalKey = _goalState!.statusKey),
            ),
          if (_turnRunning && (_steeringQueue.isNotEmpty || _followUpQueue.isNotEmpty))
            _QueueBar(
              steering: _steeringQueue,
              followUp: _followUpQueue,
              clearing: _clearingQueue,
              onClear: _clearQueue,
            ),
          Expanded(
            child: LayoutBuilder(
              builder: (context, constraints) {
                final popupMaxH = constraints.maxHeight > 32
                    ? (constraints.maxHeight - 12).clamp(80.0, 260.0)
                    : 80.0;
                return Stack(
                  children: [
                    Positioned.fill(
                      child: _loadingHistory
                ? const Center(
                    child: SizedBox(
                      width: 22,
                      height: 22,
                      child: CircularProgressIndicator(strokeWidth: 2.2),
                    ),
                  )
                : (_lines.isEmpty && !_hasPendingSend && !_awaitingFirst)
                ? const EmptyStateView(
                    icon: Icons.chat_bubble_outline_rounded,
                    title: '向 PC 上的 agent 发送第一条指令…',
                    subtitle: '支持输入文字、图片或 / 唤起内置命令与技能',
                  )
                : Stack(
                    children: [
                      NotificationListener<ScrollNotification>(
                        onNotification: _onScrollNotification,
                        child: ListView.builder(
                    controller: _scrollController,
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                    // One leading slot for the older-history control.
                    itemCount:
                        1 + entries.length + (_sendingText != null ? 1 : 0) + _sendingImages.length + (_awaitingFirst ? 1 : 0),
                    itemBuilder: (context, index) {
                      if (index == 0) return _buildOlderHistoryRow(context);
                      final entryIndex = index - 1;
                      if (entryIndex < entries.length) {
                        final entry = entries[entryIndex];
                        final group = entry.group;
                        if (group != null) return _buildProcessGroup(context, group);
                        return _buildLine(context, entry.line!);
                      }
                      var pendingIndex = entryIndex - entries.length;
                      if (_sendingText != null) {
                        if (pendingIndex == 0) {
                          final bubbleMaxWidth = (MediaQuery.sizeOf(context).width * 0.84).clamp(240.0, 420.0);
                          return Align(
                            alignment: Alignment.centerRight,
                            child: Container(
                              margin: const EdgeInsets.symmetric(vertical: 4),
                              padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 9),
                              constraints: BoxConstraints(maxWidth: bubbleMaxWidth),
                              decoration: BoxDecoration(
                                color: AppColors.brandSoft,
                                border: Border.all(color: AppColors.brandBorder.withValues(alpha: 0.7)),
                                borderRadius: const BorderRadius.only(
                                  topLeft: Radius.circular(16),
                                  topRight: Radius.circular(16),
                                  bottomLeft: Radius.circular(16),
                                  bottomRight: Radius.circular(4),
                                ),
                              ),
                              child: Text(_sendingText!, style: const TextStyle(fontSize: 13.5, height: 1.45)),
                            ),
                          );
                        }
                        pendingIndex -= 1;
                      }
                      if (pendingIndex < _sendingImages.length) {
                        return SendingImageBubble(image: _sendingImages[pendingIndex]);
                      }
                      return Align(
                        alignment: Alignment.centerLeft,
                        child: Container(
                          margin: const EdgeInsets.symmetric(vertical: 4),
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const SizedBox(
                                width: 13,
                                height: 13,
                                child: CircularProgressIndicator(strokeWidth: 1.8),
                              ),
                              const SizedBox(width: 8),
                              Text(
                                '正在回复…',
                                style: const TextStyle(fontSize: 12, color: Colors.black45, fontStyle: FontStyle.italic),
                              ),
                            ],
                          ),
                        ),
                      );
                    },
                  ),
                      ),
                      // 悬浮"回到底部"（PC ChatWindow 同款）：磁吸脱开且
                      // 离底时浮现，一键回底并重新吸附。
                      if (_awayFromBottom)
                        Positioned(
                          right: 12,
                          bottom: 12,
                          child: FloatingActionButton.small(
                            heroTag: 'chat-scroll-to-bottom',
                            onPressed: _scrollToBottomAndReattach,
                            tooltip: _turnRunning ? '跳到最新' : '回到底部',
                            child: const Icon(Icons.arrow_downward, size: 20),
                          ),
                        ),
                    ],
                  ),
                    ),
                    if (_slashOpen)
                      Positioned(
                        left: 12,
                        right: 12,
                        bottom: 4,
                        child: ConstrainedBox(
                          key: const Key('slash-command-popup'),
                          constraints: BoxConstraints(maxHeight: popupMaxH),
                          child: Material(
                            color: AppColors.surface,
                            elevation: 6,
                            shadowColor: const Color(0x24000000),
                            clipBehavior: Clip.antiAlias,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(14),
                              side: const BorderSide(color: AppColors.border),
                            ),
                            child: ListView(
                              shrinkWrap: true,
                              padding: const EdgeInsets.symmetric(vertical: 4),
                              children: _buildSlashPopupChildren(),
                            ),
                          ),
                        ),
                      ),
                  ],
                );
              },
            ),
          ),
          if (widget.offlineBanner != null) widget.offlineBanner!,
          SafeArea(
            top: false,
            bottom: widget.onOpenDrawer == null,
            child: Padding(
              padding: EdgeInsets.fromLTRB(
                12,
                widget.offlineBanner != null ? 4 : 8,
                12,
                widget.onOpenDrawer != null ? 8 : 10,
              ),
              // 卡片式输入区（对齐参考稿）：整块白卡承载输入 + 工具条，
              // 模型选择从标题栏挪到卡片底部，发送键做成圆形，空输入时置灰。
              child: Container(
                decoration: BoxDecoration(
                  color: Colors.white,
                  borderRadius: BorderRadius.circular(18),
                  border: Border.all(
                    color: _turnRunning ? const Color(0xFFEAB836) : const Color(0xFFE6E6E9),
                    width: _turnRunning ? 1.4 : 1,
                  ),
                  boxShadow: const [
                    BoxShadow(color: Color(0x0D000000), blurRadius: 10, offset: Offset(0, 2)),
                  ],
                ),
                padding: const EdgeInsets.fromLTRB(14, 4, 10, 8),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    PendingImagesBar(
                      images: _pendingImages,
                      onRemove: _removePendingImage,
                    ),
                    TextField(
                      controller: _promptController,
                      enabled: ready,
                      onChanged: _onPromptChanged,
                      onSubmitted: (_) => _send(),
                      // 长指令不再挤在一行里横向滚动：随正文换行长高，
                      // 到 5 行封顶后框内滚动，键盘回车键仍作发送。
                      minLines: 1,
                      maxLines: 5,
                      keyboardType: TextInputType.multiline,
                      textInputAction: TextInputAction.send,
                      contextMenuBuilder: buildChineseTextSelectionMenu,
                      style: const TextStyle(fontSize: 15, height: 1.35),
                      decoration: InputDecoration(
                        hintText: _turnRunning ? '回合进行中，发送将插队…' : '发消息…（/ 唤起命令）',
                        hintStyle: const TextStyle(fontSize: 15, color: Color(0xFF9A9AA2)),
                        border: InputBorder.none,
                        isDense: true,
                        contentPadding: const EdgeInsets.symmetric(vertical: 10),
                      ),
                    ),
                    Row(
                      children: [
                        _ModelChip(
                          model: _currentModel,
                          modelNames: _modelNames,
                          busy: _switchingModel,
                          onTap: _pickModel,
                        ),
                        const Spacer(),
                        _ComposerAttachButton(
                          enabled: ready && !_pickingImages && _pendingImages.length < maxAttachedImages,
                          onTap: _openImageSourceSheet,
                        ),
                        const SizedBox(width: 6),
                        ValueListenableBuilder<TextEditingValue>(
                          valueListenable: _promptController,
                          builder: (context, value, _) {
                            final hasDraft = value.text.trim().isNotEmpty || _pendingImages.isNotEmpty;
                            final isBusy = _turnRunning || _awaitingFirst;
                            final showStop = isBusy && !hasDraft;
                            final enabled = ready && (showStop ? (_sessionId != null && !_aborting) : hasDraft);
                            return _ComposerActionButton(
                              enabled: enabled,
                              showStop: showStop,
                              steerMode: _turnRunning && hasDraft,
                              onTap: showStop ? _abort : _send,
                            );
                          },
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Collapsible thinking card (desktop-aligned): shows the model's reasoning
/// dimmed and collapsed by default, expandable to the full text.
/// Queued steering / follow-up messages bar (PC ChatInput parity): shows
/// what is queued while a turn is running, with a clear-all action.
class _QueueBar extends StatelessWidget {
  final List<String> steering;
  final List<String> followUp;
  final bool clearing;
  final VoidCallback onClear;

  const _QueueBar({
    required this.steering,
    required this.followUp,
    required this.clearing,
    required this.onClear,
  });

  @override
  Widget build(BuildContext context) {
    final total = steering.length + followUp.length;
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 4, 12, 0),
      decoration: BoxDecoration(
        color: const Color(0xFFFFF8E1),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: const Color(0xFFEAB836)),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(10, 8, 6, 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.bolt, size: 14, color: Color(0xFFB8860B)),
                const SizedBox(width: 5),
                Text(
                  '已排队 $total 条（回合中送达）',
                  style: const TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.bold,
                    color: Color(0xFF8D6E00),
                  ),
                ),
                const Spacer(),
                TextButton(
                  style: TextButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                  ),
                  onPressed: clearing ? null : onClear,
                  child: clearing
                      ? const SizedBox(
                          width: 12,
                          height: 12,
                          child: CircularProgressIndicator(strokeWidth: 1.6),
                        )
                      : const Text('清空', style: TextStyle(fontSize: 12, color: Color(0xFFB8860B))),
                ),
              ],
            ),
            for (final text in steering)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  '⚡ 插队：${text.trim().isEmpty ? '[图片]' : text}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12, color: Color(0xFF8D6E00)),
                ),
              ),
            for (final text in followUp)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  '⏭ 排队：${text.trim().isEmpty ? '[图片]' : text}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12, color: Colors.black54),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _ThinkingCard extends StatelessWidget {
  final ChatLine line;
  final bool expanded;
  final VoidCallback onToggle;

  const _ThinkingCard({required this.line, required this.expanded, required this.onToggle});

  @override
  Widget build(BuildContext context) {
    final preview = line.text.length > 80 ? '${line.text.substring(0, 80)}…' : line.text;
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 4),
      decoration: BoxDecoration(
        color: AppColors.brandSoft.withValues(alpha: 0.55),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: AppColors.brandBorder.withValues(alpha: 0.6)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            onTap: onToggle,
            borderRadius: BorderRadius.circular(12),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
              child: Row(
                children: [
                  const Icon(Icons.psychology_outlined, size: 15, color: AppColors.brand),
                  const SizedBox(width: 6),
                  const Text(
                    '思考过程',
                    style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppColors.brandInk),
                  ),
                  const SizedBox(width: 8),
                  if (!expanded)
                    Expanded(
                      child: Text(
                        preview,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 11.5, fontStyle: FontStyle.italic, color: AppColors.textMuted),
                      ),
                    )
                  else
                    const Spacer(),
                  AnimatedRotation(
                    turns: expanded ? 0 : -0.25,
                    duration: const Duration(milliseconds: 140),
                    child: const Icon(Icons.expand_more, size: 16, color: AppColors.textMuted),
                  ),
                ],
              ),
            ),
          ),
          if (expanded)
            Padding(
              padding: const EdgeInsets.fromLTRB(11, 0, 11, 10),
              child: Text(
                line.text,
                style: const TextStyle(
                  fontSize: 12,
                  height: 1.45,
                  fontStyle: FontStyle.italic,
                  color: AppColors.textSecondary,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// Model request failure / stopped-turn card, mirroring the desktop
/// AssistantOutcome: failures get a red-bordered card with the provider's
/// error detail; aborts get a muted "已停止" card.
class _OutcomeCard extends StatelessWidget {
  final ChatLine line;

  const _OutcomeCard({required this.line});

  @override
  Widget build(BuildContext context) {
    final stopped = line.stopped;
    final color = stopped ? AppColors.textMuted : AppColors.danger;
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.symmetric(vertical: 4),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: stopped ? AppColors.surface : AppColors.dangerBg,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: stopped ? AppColors.border : AppColors.dangerBorder),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            stopped ? '已停止' : '模型请求失败',
            style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: color),
          ),
          if (line.text.isNotEmpty) ...[
            const SizedBox(height: 3),
            Text(line.text, style: TextStyle(fontSize: 12.5, height: 1.45, color: color)),
          ],
        ],
      ),
    );
  }
}

/// Collapsible tool card mirroring the desktop ToolCallBlock: header with a
/// readable action title, raw tool name and running/error state, expandable
/// args JSON, paired result text, and any images the tool returned.
class _ToolCard extends StatelessWidget {
  final ChatLine line;
  final bool expanded;
  final VoidCallback onToggle;
  /// Resolves result images. Null disables them (nothing to load from).
  final TranscriptImageCache? imageCache;
  final String? sessionId;

  const _ToolCard({
    required this.line,
    required this.expanded,
    required this.onToggle,
    this.imageCache,
    this.sessionId,
  });

  IconData get _icon {
    final name = (line.toolName ?? '').toLowerCase();
    if (name == 'bash' || name == 'powershell' || name.contains('command')) return Icons.terminal;
    if (name == 'read') return Icons.description_outlined;
    if (name == 'write' || name == 'edit' || name == 'multiedit') return Icons.edit_outlined;
    if (name.startsWith('browser')) return Icons.language;
    if (name.contains('search') || name.contains('fetch')) return Icons.travel_explore;
    return Icons.build_outlined;
  }

  @override
  Widget build(BuildContext context) {
    final actionTitle = toolActionTitle(line.toolName ?? 'tool', line.input);
    final hasInput = line.input?.isNotEmpty ?? false;
    final showImages = imageCache != null && sessionId != null && line.resultImages.isNotEmpty;
    // A tool whose only output is a screenshot still has something to open.
    final hasBody = hasInput || (line.resultText?.isNotEmpty ?? false) || showImages;
    // Collapsed cards never show the args. Serializing a large edit/write
    // input on every streaming snapshot is pure waste, so build it only when
    // the card is open.
    final inputJson = expanded && hasInput ? const JsonEncoder.withIndent('  ').convert(line.input) : null;
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 4),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: line.resultIsError ? AppColors.dangerBorder : AppColors.border,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            onTap: hasBody ? onToggle : null,
            borderRadius: BorderRadius.circular(12),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              child: Row(
                children: [
                  Container(
                    width: 24,
                    height: 24,
                    decoration: BoxDecoration(
                      color: line.resultIsError ? AppColors.dangerBg : AppColors.surfaceMuted,
                      borderRadius: BorderRadius.circular(7),
                    ),
                    child: Icon(
                      _icon,
                      size: 14,
                      color: line.resultIsError ? AppColors.danger : AppColors.textSecondary,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      actionTitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: AppColors.textPrimary),
                    ),
                  ),
                  const SizedBox(width: 6),
                  ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 72),
                    child: Text(
                      line.toolName ?? 'tool',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 10.5, fontFamily: 'monospace', color: AppColors.textMuted),
                    ),
                  ),
                  if (line.resultIsError) ...[
                    const SizedBox(width: 6),
                    const StatusBadge(
                      label: '失败',
                      foreground: AppColors.danger,
                      background: AppColors.dangerBg,
                    ),
                  ],
                  const SizedBox(width: 6),
                  if (line.running)
                    const SizedBox(
                      width: 13,
                      height: 13,
                      child: CircularProgressIndicator(strokeWidth: 1.8),
                    )
                  else
                    AnimatedRotation(
                      turns: expanded ? 0 : -0.25,
                      duration: const Duration(milliseconds: 140),
                      child: Icon(hasBody ? Icons.expand_more : Icons.remove, size: 16, color: AppColors.textMuted),
                    ),
                ],
              ),
            ),
          ),
          AnimatedSize(
            duration: const Duration(milliseconds: 160),
            curve: Curves.easeOutCubic,
            alignment: Alignment.topCenter,
            child: expanded && hasBody
                ? Container(
                    width: double.infinity,
                    decoration: const BoxDecoration(
                      border: Border(top: BorderSide(color: AppColors.border)),
                    ),
                    padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (inputJson != null) ...[
                          const Padding(
                            padding: EdgeInsets.only(bottom: 4),
                            child: Text(
                              '参数',
                              style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: AppColors.textMuted),
                            ),
                          ),
                          Container(
                            width: double.infinity,
                            padding: const EdgeInsets.all(8),
                            decoration: BoxDecoration(
                              color: AppColors.surfaceMuted,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: Text(
                              inputJson,
                              style: const TextStyle(fontSize: 10.5, fontFamily: 'monospace', color: AppColors.textPrimary),
                            ),
                          ),
                        ],
                        if (line.resultText?.isNotEmpty ?? false) ...[
                          Padding(
                            padding: const EdgeInsets.only(top: 8, bottom: 4),
                            child: Row(
                              children: [
                                Text(
                                  line.resultIsError ? '结果（出错）' : '结果',
                                  style: TextStyle(
                                    fontSize: 10.5,
                                    fontWeight: FontWeight.w600,
                                    color: line.resultIsError ? AppColors.danger : AppColors.textMuted,
                                  ),
                                ),
                                const Spacer(),
                                InkWell(
                                  onTap: () {
                                    Clipboard.setData(ClipboardData(text: line.resultText!));
                                    ScaffoldMessenger.of(context).showSnackBar(
                                      const SnackBar(content: Text('已复制工具输出')),
                                    );
                                  },
                                  child: const Icon(Icons.copy_rounded, size: 13, color: AppColors.textMuted),
                                ),
                              ],
                            ),
                          ),
                          Container(
                            padding: const EdgeInsets.all(8),
                            decoration: BoxDecoration(
                              color: line.resultIsError ? AppColors.dangerBg : AppColors.surfaceSubtle,
                              borderRadius: BorderRadius.circular(8),
                              border: Border.all(
                                color: line.resultIsError ? AppColors.dangerBorder : AppColors.border,
                              ),
                            ),
                            child: Text(
                              line.resultText!,
                              maxLines: 14,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 10.5, fontFamily: 'monospace', color: AppColors.textPrimary),
                            ),
                          ),
                        ],
                        // Images the tool returned (screenshots, diffs, read
                        // pictures), shown only while the card is open like
                        // the rest of the body.
                        if (showImages)
                          for (final image in line.resultImages)
                            Align(
                              alignment: Alignment.centerLeft,
                              child: ChatImage(
                                ref: image,
                                sessionId: sessionId!,
                                cache: imageCache!,
                              ),
                            ),
                      ],
                    ),
                  )
                : const SizedBox(width: double.infinity),
          ),
        ],
      ),
    );
  }
}

/// One completed turn's folded process, mirroring the desktop
/// ProcessDetailsGroup: a "过程详情 · N 条消息 · M 次工具调用" header that hides
/// the thinking cards and tool cards until tapped.
class _ProcessGroupCard extends StatelessWidget {
  final int messageCount;
  final int toolCallCount;
  final bool expanded;
  final VoidCallback onToggle;
  final List<Widget> children;

  const _ProcessGroupCard({
    required this.messageCount,
    required this.toolCallCount,
    required this.expanded,
    required this.onToggle,
    required this.children,
  });

  @override
  Widget build(BuildContext context) {
    final parts = <String>['过程详情', '$messageCount 条消息'];
    if (toolCallCount > 0) parts.add('$toolCallCount 次工具调用');
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            onTap: onToggle,
            borderRadius: BorderRadius.circular(6),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 4),
              child: Row(
                children: [
                  AnimatedRotation(
                    turns: expanded ? 0.25 : 0,
                    duration: const Duration(milliseconds: 140),
                    child: const Icon(Icons.chevron_right, size: 14, color: Colors.black45),
                  ),
                  const SizedBox(width: 4),
                  Expanded(
                    child: Text(
                      parts.join(' · '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12, color: Colors.black54),
                    ),
                  ),
                ],
              ),
            ),
          ),
          AnimatedSize(
            duration: const Duration(milliseconds: 160),
            curve: Curves.easeOutCubic,
            alignment: Alignment.topCenter,
            child: expanded
                ? Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children)
                : const SizedBox(width: double.infinity),
          ),
        ],
      ),
    );
  }
}

/// Compact current-model chip shown in the composer toolbar; opens the picker
/// sheet.
class _ModelChip extends StatelessWidget {
  final Map<String, String>? model;
  final Map<String, String> modelNames;
  final bool busy;
  final VoidCallback onTap;

  const _ModelChip({
    required this.model,
    required this.modelNames,
    required this.busy,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    // Show the catalog display name (desktop parity) instead of the raw
    // upstream model id; fall back to the id if the catalog is not loaded yet.
    var label = '选择模型';
    if (busy) {
      label = '切换中…';
    } else {
      final m = model;
      if (m != null) {
        label = modelNames['${m['provider']}/${m['modelId']}'] ?? m['modelId'] ?? label;
      }
    }
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(14),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        decoration: BoxDecoration(
          color: const Color(0xFFF3F3F5),
          borderRadius: BorderRadius.circular(14),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.memory, size: 14, color: Color(0xFF7A7A82)),
            const SizedBox(width: 5),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 150),
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: Color(0xFF3C3C42)),
              ),
            ),
            const SizedBox(width: 1),
            const Icon(Icons.expand_more, size: 15, color: Color(0xFF7A7A82)),
          ],
        ),
      ),
    );
  }
}

/// Compact image-attachment button in the composer toolbar.
class _ComposerAttachButton extends StatelessWidget {
  final bool enabled;
  final VoidCallback onTap;

  const _ComposerAttachButton({required this.enabled, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      enabled: enabled,
      label: '添加图片',
      child: Tooltip(
        message: '添加图片',
        child: Material(
          color: const Color(0xFFF3F3F5),
          shape: const CircleBorder(),
          child: InkWell(
            key: const Key('composer-attach-image'),
            customBorder: const CircleBorder(),
            onTap: enabled ? onTap : null,
            child: SizedBox(
              width: 36,
              height: 36,
              child: Icon(
                Icons.add_photo_alternate_outlined,
                size: 19,
                color: enabled ? const Color(0xFF4E4E56) : const Color(0xFFBDBDC4),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Multi-state circular composer action button:
/// - idle + empty: disabled grey send arrow
/// - idle + draft: primary send arrow (`prompt`)
/// - busy + empty: dark stop square (`abort`)
/// - busy + draft: amber steer arrow (`steer`)
class _ComposerActionButton extends StatelessWidget {
  final bool enabled;
  final bool showStop;
  final bool steerMode;
  final VoidCallback onTap;

  const _ComposerActionButton({
    required this.enabled,
    required this.showStop,
    required this.steerMode,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final activeBg = showStop
        ? AppColors.textPrimary
        : (steerMode ? const Color(0xFFD97706) : Theme.of(context).colorScheme.primary);
    final label = showStop ? '中止当前回合' : (steerMode ? '插队发送' : '发送');
    return Semantics(
      button: true,
      enabled: enabled,
      label: label,
      child: Tooltip(
        message: label,
        child: Material(
          color: enabled ? activeBg : const Color(0xFFE9E9EC),
          shape: const CircleBorder(),
          child: InkWell(
            key: Key(showStop ? 'composer-stop' : 'composer-send'),
            customBorder: const CircleBorder(),
            onTap: enabled ? onTap : null,
            child: SizedBox(
              width: 38,
              height: 38,
              child: Icon(
                showStop ? Icons.stop_rounded : Icons.arrow_upward,
                size: showStop ? 21 : 20,
                color: enabled ? Colors.white : const Color(0xFFAFAFB6),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
