/// History paging in the chat page: the first page is windowed, older pages
/// prepend without moving the reader, and message ordinals stay unique across
/// pages so live events never collide with history.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/core/remote_connection.dart';
import 'package:pi_remote/pages/chat_page.dart';

/// Records every request and answers from a script the test controls.
class FakeConnection extends RemoteConnection {
  final requests = <String>[];
  final params = <String, Object?>{};
  final _answers = <String, Future<Map<String, dynamic>> Function()>{};

  FakeConnection({
    required super.relayUrl,
    required super.deviceId,
    required super.deviceLabel,
  });

  /// Answer `method` with the result of [produce] from now on.
  void on(String method, Future<Map<String, dynamic>> Function() produce) {
    _answers[method] = produce;
  }

  @override
  Future<void> subscribe(String topic, String key) async {}

  @override
  Future<void> unsubscribe(String topic, String key) async {}

  @override
  Future<Map<String, dynamic>> request(String method, Object? params) async {
    requests.add(method);
    this.params[method] = params;
    final answer = _answers[method];
    if (answer != null) return answer();
    if (method == 'sessions.list') return {'runningSessionIds': <dynamic>[]};
    if (method == 'models.preferences.get') return {'models': <dynamic>[]};
    return <String, dynamic>{};
  }
}

Map<String, dynamic> message(String role, String text) => {'role': role, 'content': text};

/// A paged detail whose `context` carries the paging fields a real PC sends.
Map<String, dynamic> pagedDetail({
  required List<Map<String, dynamic>> messages,
  required int totalMessages,
  String? previousCursor,
}) => {
      'context': {
        'messages': messages,
        'totalMessages': totalMessages,
        'loadedMessages': messages.length,
        'truncatedBefore': previousCursor != null,
        'previousCursor': ?previousCursor,
        'historyRevision': 'rev-1',
      },
    };

/// Turn a long page into lines tall enough to scroll.
List<Map<String, dynamic>> longPage(int count, String prefix) => [
      for (var i = 0; i < count; i++) ...[
        message('user', '$prefix q $i'),
        message('assistant', '$prefix a $i ${'x' * 40}'),
      ],
    ];

Future<void> pumpPage(WidgetTester tester, FakeConnection connection) async {
  await tester.pumpWidget(MaterialApp(home: ChatPage(connection: connection, sessionId: 's1', title: '会话')));
  // Let sessions.get resolve and the first frame settle.
  for (var i = 0; i < 5; i++) {
    await tester.pump(const Duration(milliseconds: 60));
  }
}

/// The transcript's scroll controller, as wired by the chat page.
ScrollController listController(WidgetTester tester) =>
    tester.widget<ListView>(find.byType(ListView)).controller!;

void main() {
  group('first page', () {
    testWidgets('sessions.get asks for a windowed history', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on('sessions.get', () async => pagedDetail(messages: [], totalMessages: 0));

      await pumpPage(tester, connection);

      final params = connection.params['sessions.get'] as Map;
      expect(params['historyWindow'], {'maxTurns': 10, 'maxBytes': 1024 * 1024});
    });

    testWidgets('an unpaged response still renders (older PC or test fixture)', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on('sessions.get', () async => {
            'context': {'messages': [message('user', '你好'), message('assistant', '你好！')]},
          });

      await pumpPage(tester, connection);

      expect(find.text('你好'), findsOneWidget);
      // Nothing older to load, so no control is offered.
      expect(find.text('加载更早的消息'), findsNothing);
    });

    testWidgets('opening lands at the bottom of the loaded page without paging older', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      var olderCalls = 0;
      connection.on(
        'sessions.get',
        () async => pagedDetail(messages: longPage(8, 'new'), totalMessages: 80, previousCursor: 'c1'),
      );
      connection.on('sessions.contextPage', () async {
        olderCalls += 1;
        return {'context': pagedDetail(messages: longPage(8, 'old'), totalMessages: 80)['context']};
      });

      await pumpPage(tester, connection);
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 60));
      }

      final controller = listController(tester);
      expect(controller.position.maxScrollExtent, greaterThan(0));
      expect(
        controller.offset,
        closeTo(0.0, 0.5),
        reason: 'reversed list keeps newest content anchored at offset 0 on first paint',
      );
      expect(olderCalls, 0, reason: 'opening a long conversation must not auto-trigger older history');
      expect(find.byTooltip('回到底部'), findsNothing);
    });

    testWidgets('tapping jump-to-bottom after scrolling away returns to exact offset 0', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on(
        'sessions.get',
        () async => pagedDetail(messages: longPage(8, 'new'), totalMessages: 80, previousCursor: 'c1'),
      );

      await pumpPage(tester, connection);
      final gesture = await tester.startGesture(tester.getCenter(find.byType(ListView)));
      for (var i = 0; i < 6; i++) {
        await gesture.moveBy(const Offset(0, 120));
        await tester.pump(const Duration(milliseconds: 16));
      }
      await gesture.up();
      await tester.pumpAndSettle();

      expect(listController(tester).offset, greaterThan(120));
      expect(find.byTooltip('回到底部'), findsOneWidget);

      await tester.tap(find.byTooltip('回到底部'));
      await tester.pumpAndSettle();

      expect(listController(tester).offset, closeTo(0.0, 0.5));
      expect(find.byTooltip('回到底部'), findsNothing);
    });

    testWidgets('a truncated history offers the older page', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on(
        'sessions.get',
        () async => pagedDetail(messages: longPage(2, 'new'), totalMessages: 40, previousCursor: 'c1'),
      );

      await pumpPage(tester, connection);

      expect(find.text('加载更早的消息'), findsOneWidget);
    });
  });

  group('loading an older page', () {
    testWidgets('scrolling up to the top loads the page before and keeps the reader in place',
        (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on(
        'sessions.get',
        () async => pagedDetail(messages: longPage(8, 'new'), totalMessages: 80, previousCursor: 'c1'),
      );
      var olderCalls = 0;
      final olderReply = Completer<Map<String, dynamic>>();
      connection.on('sessions.contextPage', () {
        olderCalls += 1;
        return olderReply.future;
      });

      await pumpPage(tester, connection);
      // Opening lands at offset 0 (bottom); drag downward to scroll toward
      // the top (maxScrollExtent) until auto-paging triggers, then lift the
      // finger before the reply arrives so we test pure prepend anchoring.
      final gesture = await tester.startGesture(tester.getCenter(find.byType(ListView)));
      for (var i = 0; i < 15 && olderCalls == 0; i++) {
        await gesture.moveBy(const Offset(0, 150));
        await tester.pump(const Duration(milliseconds: 16));
      }
      await gesture.up();
      // Let scroll inertia settle without waiting forever on the loading spinner.
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 60));
      }
      expect(olderCalls, 1, reason: 'reaching the top should load the older page');

      final offsetBefore = listController(tester).offset;
      final maxBefore = listController(tester).position.maxScrollExtent;

      olderReply.complete({'context': pagedDetail(messages: longPage(8, 'old'), totalMessages: 80)['context']});
      await tester.pumpAndSettle();

      final offset = listController(tester).offset;
      final max = listController(tester).position.maxScrollExtent;
      // In a reversed list, offset is measured from the bottom, so prepending
      // older messages extends maxScrollExtent upward while offset stays put.
      expect(max, greaterThan(maxBefore));
      expect(offset, closeTo(offsetBefore, 0.5),
          reason: 'the reader is held on the exact same message, not shifted or jumped');

      // Jump to the very top (maxScrollExtent in a reversed list): the
      // prepended page is what the reader finds there.
      listController(tester).jumpTo(max);
      for (var i = 0; i < 4; i++) {
        await tester.pump(const Duration(milliseconds: 60));
      }
      expect(find.text('old q 0'), findsOneWidget);
    });

    testWidgets('the request carries the cursor and the same window', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on(
        'sessions.get',
        () async => pagedDetail(messages: longPage(2, 'new'), totalMessages: 40, previousCursor: 'cursor-abc'),
      );
      connection.on('sessions.contextPage', () async => {'context': pagedDetail(messages: [], totalMessages: 40)['context']});

      await pumpPage(tester, connection);
      await tester.tap(find.text('加载更早的消息'));
      await tester.pump(const Duration(milliseconds: 60));

      final params = connection.params['sessions.contextPage'] as Map;
      expect(params['cursor'], 'cursor-abc');
      expect(params['maxTurns'], 10);
      expect(params['maxBytes'], 1024 * 1024);
    });

    testWidgets('a stale cursor stops paging without surfacing an error', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on(
        'sessions.get',
        () async => pagedDetail(messages: longPage(2, 'new'), totalMessages: 40, previousCursor: 'stale'),
      );
      connection.on(
        'sessions.contextPage',
        () async => throw const RpcException('STALE_CURSOR', 'Session history changed; reload the latest page'),
      );

      await pumpPage(tester, connection);
      await tester.tap(find.text('加载更早的消息'));
      for (var i = 0; i < 4; i++) {
        await tester.pump(const Duration(milliseconds: 60));
      }

      expect(find.textContaining('Session history changed'), findsNothing);
      expect(find.text('加载更早的消息'), findsNothing);
      expect(find.text('加载失败，点击重试'), findsNothing,
          reason: 'a stale cursor is not a retryable failure');
      expect(find.textContaining('new q 0'), findsOneWidget);
    });

    testWidgets('a transient failure keeps the cursor and offers a retry', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on(
        'sessions.get',
        () async => pagedDetail(messages: longPage(2, 'new'), totalMessages: 40, previousCursor: 'c1'),
      );
      var attempts = 0;
      connection.on('sessions.contextPage', () async {
        attempts += 1;
        if (attempts == 1) throw const RpcException('GATEWAY_TIMEOUT', 'gateway did not answer in time');
        return {'context': pagedDetail(messages: longPage(1, 'old'), totalMessages: 40)['context']};
      });

      await pumpPage(tester, connection);
      await tester.tap(find.text('加载更早的消息'));
      for (var i = 0; i < 4; i++) {
        await tester.pump(const Duration(milliseconds: 60));
      }

      // Paging is not dead: the reader can try again.
      expect(find.text('加载失败，点击重试'), findsOneWidget);
      expect(find.textContaining('gateway did not answer'), findsNothing,
          reason: 'a transient failure should not be a banner');

      await tester.tap(find.text('加载失败，点击重试'));
      for (var i = 0; i < 4; i++) {
        await tester.pump(const Duration(milliseconds: 60));
      }

      expect(attempts, 2);
      expect(find.text('加载失败，点击重试'), findsNothing);
      expect(find.textContaining('old q 0'), findsOneWidget);
    });

    testWidgets('the control disappears once the last page is loaded', (tester) async {
      final connection = FakeConnection(relayUrl: 'ws://r', deviceId: 'd', deviceLabel: 'phone');
      connection.on(
        'sessions.get',
        () async => pagedDetail(messages: longPage(2, 'new'), totalMessages: 6, previousCursor: 'c1'),
      );
      connection.on(
        'sessions.contextPage',
        () async => {'context': pagedDetail(messages: longPage(1, 'old'), totalMessages: 6)['context']},
      );

      await pumpPage(tester, connection);
      expect(find.text('加载更早的消息'), findsOneWidget);

      await tester.tap(find.text('加载更早的消息'));
      for (var i = 0; i < 4; i++) {
        await tester.pump(const Duration(milliseconds: 60));
      }

      expect(find.text('加载更早的消息'), findsNothing);
      expect(find.textContaining('old q 0'), findsOneWidget);
    });
  });
}
