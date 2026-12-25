import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/core/app_theme.dart';
import 'package:pi_remote/widgets/extension_ui_card.dart';

Map<String, dynamic> goalSetupRequest() => {
      'type': 'extension_ui_request',
      'id': 'setup-1',
      'method': 'goal_setup',
      'defaultTurns': 100,
      'maxTurns': 10000,
      'maxBudgetMillions': 1000,
    };

Future<List<Map<String, dynamic>>> mountCard(WidgetTester tester) async {
  final bodies = <Map<String, dynamic>>[];
  await tester.pumpWidget(
    MaterialApp(
      theme: buildAppTheme(),
      home: Scaffold(
        body: SingleChildScrollView(
          child: ExtensionUiCard(
            request: goalSetupRequest(),
            onRespond: (request, body) async => bodies.add(body),
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return bodies;
}

FilledButton startButton(WidgetTester tester) =>
    tester.widget<FilledButton>(find.widgetWithText(FilledButton, '开始'));

void main() {
  testWidgets('the turn cap is prefilled and starts the goal on its own', (tester) async {
    final bodies = await mountCard(tester);
    expect(find.byKey(const Key('extension-ui-goal-setup-card')), findsOneWidget);
    expect(find.text('运行预算'), findsOneWidget);
    expect(tester.widget<TextField>(find.byKey(const Key('goal-setup-turns'))).controller!.text, '100');

    await tester.tap(find.text('开始'));
    await tester.pumpAndSettle();

    expect(bodies, [
      {'turns': 100, 'tokens': null},
    ]);
  });

  testWidgets('clearing turns and filling millions sends absolute tokens', (tester) async {
    final bodies = await mountCard(tester);
    await tester.enterText(find.byKey(const Key('goal-setup-turns')), '');
    await tester.enterText(find.byKey(const Key('goal-setup-tokens')), '0.5');
    await tester.pumpAndSettle();
    expect(find.text('= 500.0k tokens'), findsOneWidget);

    await tester.tap(find.text('开始'));
    await tester.pumpAndSettle();

    expect(bodies, [
      {'turns': null, 'tokens': 500000},
    ]);
  });

  testWidgets('both caps empty blocks the start and explains why', (tester) async {
    final bodies = await mountCard(tester);
    await tester.enterText(find.byKey(const Key('goal-setup-turns')), '');
    await tester.pumpAndSettle();

    expect(startButton(tester).onPressed, isNull);
    expect(find.text('至少填一个上限才能开始。'), findsOneWidget);

    await tester.tap(find.byType(FilledButton), warnIfMissed: false);
    await tester.pumpAndSettle();
    expect(bodies, isEmpty);
  });

  testWidgets('an out-of-range turn count is rejected in place', (tester) async {
    final bodies = await mountCard(tester);
    await tester.enterText(find.byKey(const Key('goal-setup-turns')), '0');
    await tester.pumpAndSettle();

    expect(startButton(tester).onPressed, isNull);
    expect(find.text('轮数需为 1 到 10000 之间的整数。'), findsOneWidget);
    expect(bodies, isEmpty);
  });

  testWidgets('a token budget below 1000 tokens is rejected to match PC host', (tester) async {
    final bodies = await mountCard(tester);
    await tester.enterText(find.byKey(const Key('goal-setup-turns')), '');
    await tester.enterText(find.byKey(const Key('goal-setup-tokens')), '0.0005');
    await tester.pumpAndSettle();

    expect(startButton(tester).onPressed, isNull);
    expect(find.text('预算需为 0.001 到 1000 百万之间的数字。'), findsOneWidget);
    expect(bodies, isEmpty);
  });
}