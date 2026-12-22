/// 回归测试：模型弹层被软键盘遮挡。
///
/// 搜索框聚焦后 IME 顶起，弹层必须按 viewInsets 上移并收缩到可见区，
/// 否则下半截模型列表被键盘盖住、只能盲滚。
library;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_remote/widgets/model_picker_sheet.dart';

Map<String, dynamic> prefsWithModels(int count) => {
      'models': [
        for (var i = 0; i < count; i++)
          {'id': 'm$i', 'name': '模型 $i', 'provider': 'p$i'},
      ],
      'defaultModel': {'provider': 'p0', 'modelId': 'm0'},
    };

Widget sheetUnderTest() => MaterialApp(
      home: Scaffold(
        body: Align(
          alignment: Alignment.bottomCenter,
          child: ModelPickerSheet(
            prefs: prefsWithModels(20),
            onPick: (_, _, _) async {},
            onPickDefault: () {},
          ),
        ),
      ),
    );

void main() {
  testWidgets('键盘顶起时搜索框与首行留在键盘上方', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    // 模拟 300px 高软键盘。
    tester.view.viewInsets = const FakeViewPadding(bottom: 300);
    addTearDown(tester.view.reset);

    await tester.pumpWidget(sheetUnderTest());
    await tester.pump();

    final searchRect = tester.getRect(find.byKey(const Key('model-search')));
    expect(
      searchRect.bottom,
      lessThanOrEqualTo(800 - 300),
      reason: '搜索框底边不得越过键盘上沿（800-300=500），实际 ${searchRect.bottom}',
    );
    expect(find.text('模型 0'), findsOneWidget, reason: '可见区内至少要露得出列表行');
  });

  testWidgets('无键盘时保持原有上限且列表可达', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(sheetUnderTest());
    await tester.pump();

    final searchRect = tester.getRect(find.byKey(const Key('model-search')));
    expect(searchRect.bottom, lessThanOrEqualTo(800 * 0.65),
        reason: '没开键盘时维持历史的 65% 屏高上限');
    expect(find.text('模型 0'), findsOneWidget);
  });
}
