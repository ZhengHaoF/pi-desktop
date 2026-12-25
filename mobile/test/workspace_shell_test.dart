import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/core/app_theme.dart';
import 'package:pi_remote/core/remote_connection.dart';
import 'package:pi_remote/pages/files_page.dart';
import 'package:pi_remote/pages/home_page.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _ShellFakeConnection extends RemoteConnection {
  final bool ready;
  final bool offline;
  List<Map<String, dynamic>> sessions;
  final List<RemoteHostInfo> hosts;
  final List<String> requestedMethods = [];
  final Map<String, Object?> lastParams = {};

  _ShellFakeConnection({
    this.ready = true,
    this.offline = false,
    List<Map<String, dynamic>> sessions = const [],
    this.hosts = const [],
  })  : sessions = List<Map<String, dynamic>>.from(sessions),
        super(
          relayUrl: 'wss://relay.example.com/ws',
          deviceId: 'dev-shell',
          deviceLabel: 'TestPhone',
        );

  @override
  LinkState get state => ready ? LinkState.ready : LinkState.disconnected;

  @override
  bool get isReady => ready;

  @override
  bool get isTargetHostOffline => offline;

  @override
  String? get hostId => 'host-1';

  @override
  List<RemoteHostInfo> get knownHosts => hosts;

  @override
  void refreshHosts() {}

  @override
  Future<void> subscribe(String topic, String key) async {}

  @override
  Future<Map<String, dynamic>> agentCommand(String sessionId, Map<String, dynamic> command) async {
    requestedMethods.add('agent.command:${command['type']}');
    return {};
  }

  @override
  Future<void> unsubscribe(String topic, String key) async {}

  @override
  Future<Map<String, dynamic>> request(String method, Object? params) async {
    requestedMethods.add(method);
    lastParams[method] = params;
    if (method == 'sessions.list') {
      return {'sessions': sessions, 'runningSessionIds': <String>[]};
    }
    if (method == 'agent.new') {
      return {'sessionId': 's-new', 'data': null};
    }
    if (method == 'sessions.get') {
      return {
        'session': {'id': 's1', 'cwd': r'D:\work\carhome', 'name': '调试车机'},
        'messages': <Map<String, dynamic>>[],
        'totalMessages': 0,
      };
    }
    if (method == 'models.preferences.get') {
      return {'default': null, 'enabled': <Map<String, dynamic>>[]};
    }
    if (method == 'files.list') {
      final path = (params as Map?)?['path'] as String? ?? '';
      if (path.endsWith('forbidden')) {
        throw StateError('FORBIDDEN: path not allowed');
      }
      if (path.endsWith('src')) {
        return {
          'entries': [
            {
              'name': 'main.dart',
              'path': r'D:\work\carhome\src\main.dart',
              'isDir': false,
              'type': 'file',
              'size': 256,
            },
          ],
        };
      }
      return {
        'entries': [
          {
            'name': 'src',
            'path': r'D:\work\carhome\src',
            'isDir': true,
            'type': 'directory',
            'size': 0,
          },
          {
            'name': 'README.md',
            'path': r'D:\work\carhome\README.md',
            'isDir': false,
            'type': 'file',
            'size': 128,
          },
        ],
      };
    }
    if (method == 'files.read') {
      return {
        'content': '# CarHome\nHello Workspace',
        'encoding': 'utf8',
        'mime': 'text/markdown',
        'truncated': false,
      };
    }
    return {};
  }
}

void main() {
  testWidgets('HomePage switches between 任务, 文件 (with file preview), and 我的 tabs',
      (tester) async {
    SharedPreferences.setMockInitialValues({});
    final connection = _ShellFakeConnection(
      hosts: [
        RemoteHostInfo(id: 'host-1', label: 'ZHF-WORK', online: true, lastSeenAt: null),
      ],
      sessions: [
        {
          'id': 's1',
          'cwd': r'D:\work\carhome',
          'projectRoot': r'D:\work\carhome',
          'name': '调试车机',
          'firstMessage': 'hello',
          'messageCount': 2,
          'modified': DateTime.now().toIso8601String(),
        },
      ],
    );

    await tester.pumpWidget(
      MaterialApp(theme: buildAppTheme(), home: HomePage(connection: connection)),
    );
    await tester.pumpAndSettle();

    // Tab 0 (任务): shows active conversation with WorkBuddy-style header.
    expect(find.text('调试车机'), findsOneWidget);
    expect(find.text('ZHF-WORK · carhome'), findsOneWidget);

    // Switch to Tab 1 (文件): browse directory & open file preview.
    await tester.tap(find.text('文件'));
    await tester.pumpAndSettle();
    expect(find.text('src'), findsOneWidget);
    expect(find.text('README.md'), findsOneWidget);

    await tester.tap(find.text('src'));
    await tester.pumpAndSettle();
    expect(find.text('main.dart'), findsOneWidget);
    expect(find.text('返回上级目录'), findsOneWidget);

    await tester.tap(find.text('main.dart'));
    await tester.pumpAndSettle();
    expect(find.text('# CarHome\nHello Workspace'), findsOneWidget);
    await tester.pageBack();
    await tester.pumpAndSettle();

    // Switch to Tab 2 (我的): shows multi-PC section and settings.
    await tester.tap(find.text('我的'));
    await tester.pumpAndSettle();
    expect(find.text('我的设备'), findsOneWidget);
    expect(find.text('管理 / 切换电脑'), findsOneWidget);
    expect(find.text('扫码配对'), findsOneWidget);
  });

  testWidgets('HomePage shows non-blocking offline banner when host is offline with cached session',
      (tester) async {
    SharedPreferences.setMockInitialValues({
      'remote.knownHosts': '[{"id":"host-1","label":"ZHF-WORK","online":false}]',
    });
    final connection = _ShellFakeConnection(
      ready: false,
      offline: true,
      hosts: [
        RemoteHostInfo(id: 'host-1', label: 'ZHF-WORK', online: false, lastSeenAt: null),
      ],
      sessions: [
        {
          'id': 's1',
          'cwd': r'D:\work\carhome',
          'projectRoot': r'D:\work\carhome',
          'name': '离线仍可读的任务',
          'firstMessage': 'hello',
          'messageCount': 2,
          'modified': DateTime.now().toIso8601String(),
        },
      ],
    );

    await tester.pumpWidget(
      MaterialApp(theme: buildAppTheme(), home: HomePage(connection: connection)),
    );
    await tester.pumpAndSettle();

    expect(find.text('离线仍可读的任务'), findsOneWidget);
    expect(find.text('电脑设备已离线'), findsOneWidget);
    expect(find.text('切换'), findsOneWidget);
    expect(find.text('重试'), findsOneWidget);
  });

  testWidgets('FilesPage shows friendly FORBIDDEN guidance', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final connection = _ShellFakeConnection();

    await tester.pumpWidget(
      MaterialApp(
        theme: buildAppTheme(),
        home: FilesPage(
          connection: connection,
          projectRoots: const [r'D:\work\forbidden'],
          activeRoot: r'D:\work\forbidden',
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.textContaining('未对手机端授权读取'), findsOneWidget);
  });

  testWidgets('More menu refreshes current conversation via sessions.get', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final connection = _ShellFakeConnection(
      sessions: [
        {
          'id': 's1',
          'cwd': r'D:\work\carhome',
          'projectRoot': r'D:\work\carhome',
          'name': '调试车机',
          'firstMessage': 'hello',
          'messageCount': 2,
          'modified': DateTime.now().toIso8601String(),
        },
      ],
    );

    await tester.pumpWidget(
      MaterialApp(theme: buildAppTheme(), home: HomePage(connection: connection)),
    );
    await tester.pumpAndSettle();

    final getCallsBefore = connection.requestedMethods.where((m) => m == 'sessions.get').length;
    await tester.tap(find.byTooltip('更多操作'));
    await tester.pumpAndSettle();
    expect(find.text('刷新当前对话'), findsOneWidget);
    expect(find.text('刷新会话列表'), findsNothing);

    await tester.tap(find.text('刷新当前对话'));
    await tester.pumpAndSettle();

    final getCallsAfter = connection.requestedMethods.where((m) => m == 'sessions.get').length;
    expect(getCallsAfter, getCallsBefore + 1);
    expect(find.text('已刷新当前对话'), findsOneWidget);
  });

  testWidgets(
      'New task skips model picker popup and stays on the new session after first send before persistence',
      (tester) async {
    SharedPreferences.setMockInitialValues({});
    final connection = _ShellFakeConnection(
      sessions: [
        {
          'id': 's1',
          'cwd': r'D:\work\carhome',
          'projectRoot': r'D:\work\carhome',
          'name': '旧会话任务',
          'firstMessage': 'old',
          'messageCount': 2,
          'modified': DateTime.now().toIso8601String(),
        },
      ],
    );

    await tester.pumpWidget(
      MaterialApp(theme: buildAppTheme(), home: HomePage(connection: connection)),
    );
    await tester.pumpAndSettle();
    expect(find.text('旧会话任务'), findsOneWidget);

    // Tap header "在此项目新建任务" — must enter draft directly without popping ModelPickerSheet.
    await tester.tap(find.byTooltip('在此项目新建任务'));
    await tester.pumpAndSettle();

    expect(find.text('carhome · 新任务'), findsOneWidget);
    expect(find.textContaining('使用默认模型'), findsNothing);

    // Send first message while `sessions.list` still only contains `s1`.
    await tester.enterText(find.byType(TextField), '测试新任务，随便返回一个给我');
    await tester.pump();
    await tester.tap(find.byIcon(Icons.arrow_upward));
    await tester.pump();
    for (var i = 0; i < 6; i++) {
      await tester.pump(const Duration(milliseconds: 50));
    }

    // Must use PC default (no explicit model override) and stay on the new task instead of jumping to `s1`.
    final agentNewParams = connection.lastParams['agent.new'] as Map?;
    expect(agentNewParams, isNotNull);
    expect(agentNewParams!['provider'], isNull);
    expect(find.text('carhome · 新任务'), findsOneWidget);
    expect(find.text('旧会话任务'), findsNothing);
    expect(find.text('测试新任务，随便返回一个给我'), findsOneWidget);

    // Simulate PC persisting the new session after the first message, then open
    // the drawer: sidebar and AppBar title must refresh while keeping the live chat.
    connection.sessions = [
      {
        'id': 's-new',
        'cwd': r'D:\work\carhome',
        'projectRoot': r'D:\work\carhome',
        'name': '新会话标题已落盘',
        'firstMessage': '测试新任务，随便返回一个给我',
        'messageCount': 2,
        'modified': DateTime.now().add(const Duration(seconds: 5)).toIso8601String(),
      },
      ...connection.sessions,
    ];
    await tester.tap(find.byIcon(Icons.menu_rounded));
    // Bounded pumps: the pending reply spinner keeps running indefinitely in this mock.
    for (var i = 0; i < 10; i++) {
      await tester.pump(const Duration(milliseconds: 60));
    }
    expect(find.text('新会话标题已落盘'), findsWidgets);
    expect(find.text('测试新任务，随便返回一个给我'), findsOneWidget);
  });
}
