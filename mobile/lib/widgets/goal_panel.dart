/// Floating goal panel mirrored after desktop `GoalPanel.tsx`: renders goal
/// progress, continuation budget, `goal_report` acceptance criteria checklist,
/// and `accept` / `reject` / `extend` / `stop` actions.
library;

import 'package:flutter/material.dart';

import '../core/app_theme.dart';
import 'text_selection_menu.dart';
import 'ui_kit.dart';

class RemoteGoalCriterionReport {
  final String criterion;
  final bool met;
  final String evidence;

  const RemoteGoalCriterionReport({
    required this.criterion,
    required this.met,
    required this.evidence,
  });

  factory RemoteGoalCriterionReport.fromMap(Map<String, dynamic> map) {
    return RemoteGoalCriterionReport(
      criterion: (map['criterion'] as String? ?? '').trim(),
      met: map['met'] == true,
      evidence: (map['evidence'] as String? ?? '').trim(),
    );
  }
}

class RemoteGoalReport {
  final String? summary;
  final List<RemoteGoalCriterionReport> criteria;

  const RemoteGoalReport({
    required this.criteria,
    this.summary,
  });

  static RemoteGoalReport? fromDynamic(Object? raw) {
    if (raw is! Map) return null;
    final map = Map<String, dynamic>.from(raw);
    final rawCriteria = map['criteria'];
    if (rawCriteria is! List || rawCriteria.isEmpty) return null;
    final criteria = [
      for (final item in rawCriteria)
        if (item is Map)
          RemoteGoalCriterionReport.fromMap(Map<String, dynamic>.from(item)),
    ];
    if (criteria.isEmpty) return null;
    final summary = (map['summary'] as String?)?.trim();
    return RemoteGoalReport(
      summary: (summary == null || summary.isEmpty) ? null : summary,
      criteria: criteria,
    );
  }
}

class RemoteGoalState {
  final String goal;
  final List<String> criteria;
  final String status;
  final int continuations;

  /// Null when the user capped only the token budget.
  final int? maxContinuations;

  /// Null when the user capped only the turns; goals from older hosts omit it.
  final int? budgetTokens;
  final int tokensUsed;

  /// "tokens" or "turns" when the run stopped on a cap.
  final String? budgetExhaustedReason;
  final RemoteGoalReport? report;
  final String? feedback;

  const RemoteGoalState({
    required this.goal,
    required this.criteria,
    required this.status,
    required this.continuations,
    required this.maxContinuations,
    this.budgetTokens,
    this.tokensUsed = 0,
    this.budgetExhaustedReason,
    this.report,
    this.feedback,
  });

  bool get isTerminal => status == 'accepted' || status == 'stopped';

  String get statusKey =>
      '$status:$continuations:$maxContinuations:$tokensUsed:$budgetTokens:$budgetExhaustedReason:'
      '${report?.criteria.map((c) => '${c.met}:${c.criterion}').join('|') ?? ''}';

  static RemoteGoalState? fromDynamic(Object? raw) {
    if (raw is! Map) return null;
    final map = Map<String, dynamic>.from(raw);
    final goal = (map['goal'] as String? ?? '').trim();
    if (goal.isEmpty) return null;
    final rawCriteria = map['criteria'];
    final criteria = <String>[
      if (rawCriteria is List)
        for (final item in rawCriteria)
          if (item is String && item.trim().isNotEmpty) item.trim(),
    ];
    final feedback = (map['feedback'] as String?)?.trim();
    return RemoteGoalState(
      goal: goal,
      criteria: criteria,
      status: map['status'] as String? ?? 'working',
      continuations: (map['continuations'] as num?)?.toInt() ?? 0,
      maxContinuations: (map['maxContinuations'] as num?)?.toInt(),
      budgetTokens: (map['budgetTokens'] as num?)?.toInt(),
      tokensUsed: (map['tokensUsed'] as num?)?.toInt() ?? 0,
      budgetExhaustedReason: map['budgetExhaustedReason'] as String?,
      report: RemoteGoalReport.fromDynamic(map['report']),
      feedback: (feedback == null || feedback.isEmpty) ? null : feedback,
    );
  }
}

/// Compact token count: 950 / 12.3k / 1.4M.
String formatGoalTokens(int tokens) {
  if (tokens >= 1000000) return '${(tokens / 1000000).toStringAsFixed(1)}M';
  if (tokens >= 1000) return '${(tokens / 1000).toStringAsFixed(1)}k';
  return '$tokens';
}

/// Spend line: budget first when set, otherwise the bare turn counter.
String goalUsageLabel(RemoteGoalState state) {
  final tokens = formatGoalTokens(state.tokensUsed);
  final turn = state.continuations;
  final max = state.maxContinuations;
  if (state.budgetTokens != null) {
    final budget = formatGoalTokens(state.budgetTokens!);
    return max == null
        ? '$tokens / $budget tokens · 第 $turn 轮'
        : '$tokens / $budget tokens · 第 $turn/$max 轮';
  }
  return max == null ? '$tokens tokens · 第 $turn 轮' : '$tokens tokens · 第 $turn/$max 轮';
}

class GoalPanel extends StatefulWidget {
  final RemoteGoalState state;
  final Future<void> Function(String action, {String? feedback}) onAction;
  final VoidCallback? onDismiss;

  const GoalPanel({
    required this.state,
    required this.onAction,
    this.onDismiss,
    super.key,
  });

  @override
  State<GoalPanel> createState() => _GoalPanelState();
}

(String, Color, Color, Color, String) _goalStatusVisual(RemoteGoalState state) {
  switch (state.status) {
    case 'working':
      return ('进行中', AppColors.brandInk, AppColors.brandSoft, AppColors.brandBorder, '查看 ›');
    case 'awaiting_acceptance':
      return ('待验收', AppColors.warning, AppColors.warningBg, AppColors.warningBorder, '去验收 ›');
    case 'budget_exhausted':
      return (
        state.budgetExhaustedReason == 'tokens' ? 'token 预算已用尽' : '预算已用尽',
        AppColors.danger,
        AppColors.dangerBg,
        AppColors.dangerBorder,
        '处理 ›',
      );
    case 'accepted':
      return ('已验收', AppColors.success, AppColors.successBg, AppColors.successBorder, '查看 ›');
    case 'stopped':
    default:
      return ('已停止', AppColors.textSecondary, AppColors.surfaceMuted, AppColors.border, '查看 ›');
  }
}

class _GoalPanelState extends State<GoalPanel> {
  late final ValueNotifier<RemoteGoalState> _stateNotifier;

  @override
  void initState() {
    super.initState();
    _stateNotifier = ValueNotifier<RemoteGoalState>(widget.state);
  }

  @override
  void didUpdateWidget(covariant GoalPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.state.statusKey != widget.state.statusKey ||
        oldWidget.state.goal != widget.state.goal ||
        oldWidget.state.feedback != widget.state.feedback) {
      _stateNotifier.value = widget.state;
    }
  }

  @override
  void dispose() {
    _stateNotifier.dispose();
    super.dispose();
  }

  void _openDetailSheet() {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: Colors.transparent,
      builder: (sheetContext) => _GoalDetailSheet(
        stateListenable: _stateNotifier,
        onAction: widget.onAction,
        onDismiss: widget.onDismiss == null
            ? null
            : () {
                Navigator.of(sheetContext).pop();
                widget.onDismiss?.call();
              },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = widget.state;
    final (statusLabel, fg, bg, border, cta) = _goalStatusVisual(state);
    final report = state.report;
    final metCount = report == null ? 0 : report.criteria.where((item) => item.met).length;
    final totalCount = report?.criteria.length ?? 0;

    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 6, 12, 2),
      child: Material(
        key: const Key('goal-panel'),
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(12),
        child: InkWell(
          key: const Key('goal-panel-bar'),
          borderRadius: BorderRadius.circular(12),
          onTap: _openDetailSheet,
          child: Container(
            height: 40,
            padding: const EdgeInsets.symmetric(horizontal: 10),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: border),
            ),
            child: Row(
              children: [
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                  decoration: BoxDecoration(
                    color: bg,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Container(
                        width: 6,
                        height: 6,
                        decoration: BoxDecoration(
                          color: fg,
                          shape: BoxShape.circle,
                        ),
                      ),
                      const SizedBox(width: 5),
                      Text(
                        statusLabel,
                        style: TextStyle(
                          fontSize: 11.5,
                          fontWeight: FontWeight.w600,
                          color: fg,
                        ),
                      ),
                    ],
                  ),
                ),
                if (report != null) ...[
                  const SizedBox(width: 7),
                  Text(
                    '$metCount/$totalCount',
                    style: const TextStyle(
                      fontSize: 11.5,
                      fontFamily: 'monospace',
                      fontWeight: FontWeight.w600,
                      color: AppColors.textSecondary,
                    ),
                  ),
                ],
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    state.goal,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 12.5,
                      color: AppColors.textSecondary,
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                Text(
                  cta,
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: fg,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _GoalDetailSheet extends StatefulWidget {
  final ValueNotifier<RemoteGoalState> stateListenable;
  final Future<void> Function(String action, {String? feedback}) onAction;
  final VoidCallback? onDismiss;

  const _GoalDetailSheet({
    required this.stateListenable,
    required this.onAction,
    this.onDismiss,
  });

  @override
  State<_GoalDetailSheet> createState() => _GoalDetailSheetState();
}

class _GoalDetailSheetState extends State<_GoalDetailSheet> {
  bool _feedbackOpen = false;
  final _feedbackController = TextEditingController();
  String? _pendingAction;

  @override
  void dispose() {
    _feedbackController.dispose();
    super.dispose();
  }

  Future<void> _run(String action, {String? feedback}) async {
    if (_pendingAction != null) return;
    setState(() => _pendingAction = action);
    try {
      await widget.onAction(action, feedback: feedback);
      if (!mounted) return;
      if (action == 'reject') {
        _feedbackOpen = false;
        _feedbackController.clear();
      }
      Navigator.of(context).pop();
    } finally {
      if (mounted) setState(() => _pendingAction = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final maxHeight = MediaQuery.sizeOf(context).height * 0.82;
    final viewInsetsBottom = MediaQuery.viewInsetsOf(context).bottom;

    return Padding(
      padding: EdgeInsets.only(bottom: viewInsetsBottom),
      child: ValueListenableBuilder<RemoteGoalState>(
        valueListenable: widget.stateListenable,
        builder: (context, state, _) {
          final (statusLabel, fg, bg, _, _) = _goalStatusVisual(state);
          final busy = _pendingAction != null;
          final report = state.report;
          final metCount =
              report == null ? 0 : report.criteria.where((item) => item.met).length;
          final budget = state.budgetTokens;
          final ratio = budget != null && budget > 0
              ? (state.tokensUsed / budget).clamp(0.0, 1.0)
              : null;

          return Container(
            key: const Key('goal-detail-sheet'),
            constraints: BoxConstraints(maxHeight: maxHeight),
            decoration: const BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                // Drag handle
                Center(
                  child: Container(
                    margin: const EdgeInsets.only(top: 10, bottom: 4),
                    width: 40,
                    height: 4,
                    decoration: BoxDecoration(
                      color: AppColors.borderStrong,
                      borderRadius: BorderRadius.circular(999),
                    ),
                  ),
                ),
                // Fixed header
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 8, 12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        children: [
                          StatusBadge(
                            label: statusLabel,
                            foreground: fg,
                            background: bg,
                          ),
                          if (report != null) ...[
                            const SizedBox(width: 8),
                            Text(
                              '$metCount/${report.criteria.length} 项达成',
                              style: const TextStyle(
                                fontSize: 12,
                                fontFamily: 'monospace',
                                color: AppColors.textSecondary,
                              ),
                            ),
                          ],
                          const Spacer(),
                          if (widget.onDismiss != null)
                            TextButton(
                              onPressed: busy ? null : widget.onDismiss,
                              style: TextButton.styleFrom(
                                visualDensity: VisualDensity.compact,
                                foregroundColor: AppColors.textMuted,
                              ),
                              child: const Text('暂时隐藏', style: TextStyle(fontSize: 12)),
                            ),
                          IconButton(
                            tooltip: '关闭',
                            visualDensity: VisualDensity.compact,
                            icon: const Icon(
                              Icons.close_rounded,
                              size: 20,
                              color: AppColors.textMuted,
                            ),
                            onPressed: () => Navigator.of(context).pop(),
                          ),
                        ],
                      ),
                      const SizedBox(height: 6),
                      Padding(
                        padding: const EdgeInsets.only(right: 8),
                        child: Text(
                          state.goal,
                          style: const TextStyle(
                            fontSize: 14.5,
                            height: 1.4,
                            fontWeight: FontWeight.w700,
                            color: AppColors.textPrimary,
                          ),
                        ),
                      ),
                      const SizedBox(height: 8),
                      Padding(
                        padding: const EdgeInsets.only(right: 8),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Text(
                              goalUsageLabel(state),
                              style: const TextStyle(
                                fontSize: 12,
                                fontFamily: 'monospace',
                                color: AppColors.textSecondary,
                              ),
                            ),
                            if (ratio != null) ...[
                              const SizedBox(height: 6),
                              ClipRRect(
                                borderRadius: BorderRadius.circular(999),
                                child: LinearProgressIndicator(
                                  value: ratio,
                                  minHeight: 5,
                                  backgroundColor: AppColors.surfaceMuted,
                                  color: state.status == 'budget_exhausted'
                                      ? AppColors.danger
                                      : (state.status == 'awaiting_acceptance'
                                          ? AppColors.warning
                                          : AppColors.brand),
                                ),
                              ),
                            ],
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
                const Divider(height: 1),
                // Scrollable middle
                Flexible(
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (report != null) ...[
                          const Text(
                            '验收标准',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                              color: AppColors.textMuted,
                            ),
                          ),
                          if (report.summary != null) ...[
                            const SizedBox(height: 6),
                            Text(
                              report.summary!,
                              style: const TextStyle(
                                fontSize: 12.5,
                                height: 1.45,
                                color: AppColors.textSecondary,
                              ),
                            ),
                          ],
                          const SizedBox(height: 10),
                          _CriteriaRail(
                            items: [
                              for (final item in report.criteria)
                                (
                                  criterion: item.criterion,
                                  met: item.met,
                                  evidence: item.evidence,
                                ),
                            ],
                          ),
                        ] else if (state.criteria.isNotEmpty) ...[
                          const Text(
                            '验收标准',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                              color: AppColors.textMuted,
                            ),
                          ),
                          const SizedBox(height: 8),
                          _CriteriaRail(
                            items: [
                              for (final criterion in state.criteria)
                                (criterion: criterion, met: false, evidence: ''),
                            ],
                          ),
                        ],
                        if (state.feedback != null && state.status == 'working') ...[
                          const SizedBox(height: 10),
                          Container(
                            padding: const EdgeInsets.all(10),
                            decoration: BoxDecoration(
                              color: AppColors.scaffoldBg,
                              borderRadius: BorderRadius.circular(10),
                              border: Border.all(color: AppColors.border),
                            ),
                            child: Text(
                              '反馈：${state.feedback!}',
                              style: const TextStyle(
                                fontSize: 12,
                                height: 1.4,
                                color: AppColors.textSecondary,
                              ),
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
                // Sticky footer (swaps to inline reject feedback so it stays
                // visible right above the keyboard without manual scrolling)
                const Divider(height: 1),
                SafeArea(
                  top: false,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
                    child: state.isTerminal
                        ? Row(
                            children: [
                              Text(
                                state.status == 'accepted' ? '该目标已完成验收' : '该目标已停止',
                                style: TextStyle(
                                  fontSize: 12.5,
                                  fontWeight: FontWeight.w500,
                                  color: state.status == 'accepted'
                                      ? AppColors.success
                                      : AppColors.textSecondary,
                                ),
                              ),
                              const Spacer(),
                              FilledButton.tonal(
                                onPressed: () => Navigator.of(context).pop(),
                                child: const Text('关闭'),
                              ),
                            ],
                          )
                        : (_feedbackOpen && state.status == 'awaiting_acceptance')
                            ? Column(
                                mainAxisSize: MainAxisSize.min,
                                crossAxisAlignment: CrossAxisAlignment.stretch,
                                children: [
                                  const Text(
                                    '还需要改什么？',
                                    style: TextStyle(
                                      fontSize: 12.5,
                                      fontWeight: FontWeight.w600,
                                      color: AppColors.textPrimary,
                                    ),
                                  ),
                                  const SizedBox(height: 6),
                                  TextField(
                                    key: const Key('goal-reject-feedback'),
                                    controller: _feedbackController,
                                    minLines: 2,
                                    maxLines: 4,
                                    autofocus: true,
                                    enabled: !busy,
                                    contextMenuBuilder: buildChineseTextSelectionMenu,
                                    decoration: InputDecoration(
                                      hintText: '描述需要调整的地方…',
                                      isDense: true,
                                      filled: true,
                                      fillColor: AppColors.surfaceSubtle,
                                      contentPadding: const EdgeInsets.all(10),
                                      border: OutlineInputBorder(
                                        borderRadius: BorderRadius.circular(10),
                                      ),
                                    ),
                                  ),
                                  const SizedBox(height: 8),
                                  Row(
                                    mainAxisAlignment: MainAxisAlignment.end,
                                    children: [
                                      TextButton(
                                        onPressed: busy
                                            ? null
                                            : () {
                                                setState(() {
                                                  _feedbackOpen = false;
                                                  _feedbackController.clear();
                                                });
                                              },
                                        child: const Text('取消'),
                                      ),
                                      const SizedBox(width: 8),
                                      FilledButton(
                                        onPressed: busy
                                            ? null
                                            : () => _run(
                                                  'reject',
                                                  feedback: _feedbackController.text,
                                                ),
                                        child: const Text('确认打回'),
                                      ),
                                    ],
                                  ),
                                ],
                              )
                            : Row(
                            children: [
                              OutlinedButton(
                                onPressed: busy ? null : () => _run('stop'),
                                style: OutlinedButton.styleFrom(
                                  visualDensity: VisualDensity.compact,
                                  foregroundColor: AppColors.danger,
                                  side: const BorderSide(color: AppColors.dangerBorder),
                                ),
                                child: const Text('停止目标'),
                              ),
                              const Spacer(),
                              if (state.status == 'awaiting_acceptance') ...[
                                OutlinedButton(
                                  onPressed: busy
                                      ? null
                                      : () => setState(
                                            () => _feedbackOpen = !_feedbackOpen,
                                          ),
                                  style: OutlinedButton.styleFrom(
                                    visualDensity: VisualDensity.compact,
                                  ),
                                  child: const Text('打回修改'),
                                ),
                                const SizedBox(width: 8),
                                FilledButton(
                                  onPressed: busy ? null : () => _run('accept'),
                                  style: FilledButton.styleFrom(
                                    visualDensity: VisualDensity.compact,
                                  ),
                                  child: const Text('验收通过'),
                                ),
                              ] else if (state.status == 'budget_exhausted') ...[
                                OutlinedButton(
                                  onPressed: busy ? null : () => _run('accept'),
                                  style: OutlinedButton.styleFrom(
                                    visualDensity: VisualDensity.compact,
                                  ),
                                  child: const Text('验收通过'),
                                ),
                                const SizedBox(width: 8),
                                FilledButton(
                                  onPressed: busy ? null : () => _run('extend'),
                                  style: FilledButton.styleFrom(
                                    visualDensity: VisualDensity.compact,
                                  ),
                                  child: const Text('追加预算'),
                                ),
                              ],
                            ],
                          ),
                  ),
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}

/// Row-aligned acceptance-criteria checklist rail: each row uses
/// `IntrinsicHeight` so its check node sits cleanly next to its own title
/// line and its connector stretches to the actual wrapped item height.
class _CriteriaRail extends StatefulWidget {
  final List<({String criterion, bool met, String evidence})> items;

  const _CriteriaRail({required this.items});

  @override
  State<_CriteriaRail> createState() => _CriteriaRailState();
}

class _CriteriaRailState extends State<_CriteriaRail> {
  final Set<int> _collapsed = {};

  static const _nodeSize = 16.0;

  @override
  Widget build(BuildContext context) {
    final items = widget.items;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var index = 0; index < items.length; index++)
          _buildRow(index, items[index], isLast: index == items.length - 1),
      ],
    );
  }

  Widget _buildRow(
    int index,
    ({String criterion, bool met, String evidence}) item, {
    required bool isLast,
  }) {
    final hasEvidence = item.evidence.isNotEmpty;
    final expanded = hasEvidence && !_collapsed.contains(index);

    return IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SizedBox(
            width: _nodeSize,
            child: Column(
              children: [
                const SizedBox(height: 2),
                Container(
                  width: _nodeSize,
                  height: _nodeSize,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: item.met ? AppColors.success : AppColors.surface,
                    border: item.met
                        ? null
                        : Border.all(color: AppColors.borderStrong, width: 1.5),
                  ),
                  alignment: Alignment.center,
                  child: item.met
                      ? const Icon(
                          Icons.check_rounded,
                          size: 11,
                          color: Colors.white,
                        )
                      : null,
                ),
                if (!isLast)
                  Expanded(
                    child: Container(
                      width: 2,
                      margin: const EdgeInsets.symmetric(vertical: 3),
                      decoration: BoxDecoration(
                        color: item.met
                            ? AppColors.success.withValues(alpha: 0.55)
                            : AppColors.border,
                        borderRadius: BorderRadius.circular(999),
                      ),
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Padding(
              padding: EdgeInsets.only(bottom: isLast ? 0 : 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  InkWell(
                    borderRadius: BorderRadius.circular(6),
                    onTap: !hasEvidence
                        ? null
                        : () {
                            setState(() {
                              if (!_collapsed.remove(index)) {
                                _collapsed.add(index);
                              }
                            });
                          },
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Expanded(
                          child: Text(
                            item.criterion,
                            style: TextStyle(
                              fontSize: 13,
                              height: 1.4,
                              fontWeight: item.met ? FontWeight.w600 : FontWeight.w500,
                              color: item.met
                                  ? AppColors.textPrimary
                                  : AppColors.textSecondary,
                            ),
                          ),
                        ),
                        if (hasEvidence) ...[
                          const SizedBox(width: 6),
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              expanded ? '收起' : '证据',
                              style: const TextStyle(
                                fontSize: 11.5,
                                color: AppColors.textMuted,
                              ),
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                  if (expanded) ...[
                    const SizedBox(height: 5),
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                      decoration: BoxDecoration(
                        color: AppColors.scaffoldBg,
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: AppColors.border),
                      ),
                      child: Text(
                        item.evidence,
                        style: const TextStyle(
                          fontSize: 11.5,
                          height: 1.4,
                          color: AppColors.textSecondary,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
