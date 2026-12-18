/// 回归测试：live 工具卡的 result 事件丢失（重连间隙等）时，回合结束必须
/// 把卡片从 running 扫尾停转，而不是在已完成的对话上方永远转圈。
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/core/remote_connection.dart';
import 'package:pi_remote/pages/chat_page.dart';

class _FakeConnection extends RemoteConnection {
  final events = StreamController<RemoteSessionEvent>.broadcast();

  _FakeConnection()
      : super(
          relayUrl: 'ws://relay.example:8788/ws',
          deviceId: 'dev-1',
          deviceLabel: 'phone',
        );

  @override
  bool get isReady => true;

  @override
  Stream<RemoteSessionEvent> get onEvent => events.stream;

  @override
  Future<void> subscribe(String topic, String key) async {}

  @override
  Future<void> unsubscribe(String topic, String key) async {}

  @override
  Future<Map<String, dynamic>> request(String method, Object? params) async {
    switch (method) {
      case 'sessions.get':
        return {'context': {'messages': <dynamic>[]}};
      case 'sessions.list':
        return {'runningSessionIds': <dynamic>[]};
      case 'models.preferences.get':
        return {'models': <dynamic>[]};
      default:
        return <String, dynamic>{};
    }
  }
}

void main() {
  testWidgets('回合结束扫尾未配对的工具卡，不再永远转圈', (tester) async {
    final connection = _FakeConnection();
    await tester.pumpWidget(
      MaterialApp(home: ChatPage(connection: connection, sessionId: 's1', title: '会话')),
    );
    // Let sessions.get fully land before emitting live events, or its
    // clear()+refill would wipe a card upserted in the meantime.
    for (var i = 0; i < 6; i++) {
      await tester.pump(const Duration(milliseconds: 60));
    }

    // PC 侧回合开始。
    connection.events.add(RemoteSessionEvent('agent.running', 'global', {
      'runningSessionIds': ['s1'],
    }));
    await tester.pump();

    // 流式推来一张工具卡（此时还没有任何结果事件）。
    connection.events.add(RemoteSessionEvent('agent.events', 's1', {
      'type': 'message_update',
      'message': {
        'role': 'assistant',
        'content': [
          {
            'type': 'toolCall',
            'toolCallId': 'c1',
            'toolName': 'bash',
            'input': {'command': 'echo hi', 'description': '打招呼'},
          },
        ],
      },
    }));
    await tester.pump();
    expect(find.text('打招呼'), findsOneWidget, reason: '工具卡已出现');
    expect(
      find.ancestor(
        of: find.text('打招呼'),
        matching: find.byWidgetPredicate(
          (w) => w is ConstrainedBox && w.constraints.maxWidth == 420,
        ),
      ),
      findsOneWidget,
      reason: '工具卡宽度与助手的气泡列宽一致（84% 屏宽，钳制上限 420）',
    );
    expect(find.byType(CircularProgressIndicator), findsWidgets, reason: '运行中要有转圈指示');

    // 结果事件丢失，但回合结束了（agent.running 不再包含本会话）。
    connection.events.add(RemoteSessionEvent('agent.running', 'global', {
      'runningSessionIds': <dynamic>[],
    }));
    await tester.pump();

    expect(find.text('打招呼'), findsOneWidget, reason: '工具卡本身保留');
    expect(
      find.byType(CircularProgressIndicator),
      findsNothing,
      reason: '回合结束后未配对的工具卡必须停转',
    );
  });
}
