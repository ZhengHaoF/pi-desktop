/// Shared bottom-sheet model picker used by both HomePage (new task) and
/// ChatPage (live session switch).
library;

import 'package:flutter/material.dart';

import '../core/app_theme.dart';
import 'ui_kit.dart';

/// Pi thinking level id -> Chinese display name.
const Map<String, String> thinkingLevelLabels = {
  'off': '关闭',
  'minimal': '极简',
  'low': '低',
  'medium': '中',
  'high': '高',
  'xhigh': '极高',
  'max': '最大',
};

/// Polished bottom-sheet model picker backed by `models.preferences.get`.
class ModelPickerSheet extends StatefulWidget {
  final Map<String, dynamic>? prefs;
  final Map<String, String>? current;
  final String? thinkingLevel;
  final List<String> thinkingLevels;
  final Future<void> Function(String provider, String modelId, BuildContext) onPick;
  final Future<void> Function(String level)? onThinkingLevel;
  final VoidCallback? onPickDefault;
  final String title;

  const ModelPickerSheet({
    required this.prefs,
    required this.onPick,
    this.current,
    this.thinkingLevel,
    this.thinkingLevels = const [],
    this.onThinkingLevel,
    this.onPickDefault,
    this.title = '选择模型',
    super.key,
  });

  @override
  State<ModelPickerSheet> createState() => _ModelPickerSheetState();
}

class _ModelPickerSheetState extends State<ModelPickerSheet> {
  String? _level;
  final TextEditingController _searchController = TextEditingController();
  String _query = '';

  @override
  void initState() {
    super.initState();
    _level = widget.thinkingLevel;
  }

  List<Map<String, dynamic>> _models() {
    final raw = widget.prefs?['models'];
    return <Map<String, dynamic>>[
      if (raw is List)
        for (final m in raw)
          if (m is Map) Map<String, dynamic>.from(m),
    ];
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  /// Case-insensitive match over provider/id/display name; every
  /// whitespace-separated token must hit so "deepseek flash" works.
  bool _matches(Map<String, dynamic> m) {
    final q = _query.trim().toLowerCase();
    if (q.isEmpty) return true;
    final haystack =
        '${m['provider'] ?? ''} ${m['id'] ?? ''} ${m['name'] ?? ''}'.toLowerCase();
    return q.split(RegExp(r'\s+')).every((token) => haystack.contains(token));
  }

  Future<void> _chooseLevel(String level) async {
    final onThinkingLevel = widget.onThinkingLevel;
    if (onThinkingLevel == null) return;
    setState(() => _level = level);
    await onThinkingLevel(level);
  }

  @override
  Widget build(BuildContext context) {
    final models = _models();
    final prefs = widget.prefs;
    final defaultModel = prefs?['defaultModel'];
    bool isDefault(Map<String, dynamic> m) {
      if (defaultModel is! Map) return false;
      return defaultModel['provider'] == m['provider'] && defaultModel['modelId'] == m['id'];
    }

    bool isCurrent(Map<String, dynamic> m) =>
        widget.current?['provider'] == m['provider'] && widget.current?['modelId'] == m['id'];

    final visibleModels = [for (final m in models) if (_matches(m)) m];

    // Keyboard avoidance: the search field invites the IME, whose inset
    // would otherwise slide over the sheet's lower rows (the route anchors
    // to the screen bottom and ignores viewInsets by default). Pad by the
    // inset so the sheet sits on top of the keyboard, and measure the max
    // height against the *visible* area: closed keeps the historic 65%
    // screen height, open it may use (almost) all of what the keyboard
    // leaves, since the list just scrolls inside Flexible.
    final media = MediaQuery.of(context);
    final keyboardInset = media.viewInsets.bottom;
    final visibleHeight = (media.size.height - keyboardInset).clamp(240.0, media.size.height);
    final sheetMaxHeight = keyboardInset > 0 ? visibleHeight * 0.95 : media.size.height * 0.65;

    return Padding(
      padding: EdgeInsets.only(bottom: keyboardInset),
      child: SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: sheetMaxHeight),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 8, 8),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      widget.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
                    ),
                  ),
                  IconButton(
                    icon: const Icon(Icons.close, size: 20),
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
            ),
            if (widget.thinkingLevels.isNotEmpty && widget.onThinkingLevel != null)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        const Text('思考强度', style: TextStyle(fontSize: 13, color: AppColors.textSecondary)),
                        const Spacer(),
                        Text(
                          _level == null ? '跟随默认' : (thinkingLevelLabels[_level] ?? _level!),
                          style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        for (final level in widget.thinkingLevels)
                          ChoiceChip(
                            label: Text(thinkingLevelLabels[level] ?? level),
                            selected: _level == level,
                            showCheckmark: false,
                            visualDensity: VisualDensity.compact,
                            labelStyle: const TextStyle(fontSize: 12.5),
                            onSelected: (_) => _chooseLevel(level),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            if (prefs != null)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
                child: TextField(
                  key: const Key('model-search'),
                  controller: _searchController,
                  textInputAction: TextInputAction.search,
                  onChanged: (value) => setState(() => _query = value),
                  decoration: InputDecoration(
                    hintText: '搜索模型名称或提供商',
                    hintStyle: const TextStyle(fontSize: 13, color: AppColors.textMuted),
                    prefixIcon: const Icon(Icons.search, size: 18, color: AppColors.textMuted),
                    suffixIcon: _query.isEmpty
                        ? null
                        : IconButton(
                            icon: const Icon(Icons.clear, size: 18),
                            tooltip: '清空搜索',
                            onPressed: () {
                              _searchController.clear();
                              setState(() => _query = '');
                            },
                          ),
                    filled: true,
                    fillColor: AppColors.surface,
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(10),
                      borderSide: const BorderSide(color: AppColors.border),
                    ),
                    enabledBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(10),
                      borderSide: const BorderSide(color: AppColors.border),
                    ),
                    focusedBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(10),
                      borderSide: const BorderSide(color: AppColors.brand, width: 1.4),
                    ),
                    isDense: true,
                    contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  ),
                ),
              ),
            const Divider(height: 1),
            Flexible(
              child: prefs == null
                  ? const Padding(
                      padding: EdgeInsets.symmetric(vertical: 40),
                      child: Center(
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
                            SizedBox(width: 10),
                            Text('正在加载模型列表…', style: TextStyle(fontSize: 13, color: AppColors.textMuted)),
                          ],
                        ),
                      ),
                    )
                  : models.isEmpty
                  ? const Padding(
                      padding: EdgeInsets.all(24),
                      child: Center(child: Text('没有可用模型', style: TextStyle(color: AppColors.textMuted))),
                    )
                  : visibleModels.isEmpty
                  ? Padding(
                      padding: const EdgeInsets.all(24),
                      child: Center(
                        child: Text(
                          '没有匹配「${_query.trim()}」的模型',
                          style: const TextStyle(color: AppColors.textMuted),
                        ),
                      ),
                    )
                  : ListView(
                      shrinkWrap: true,
                      // Dragging the list while searching dismisses the IME
                      // and hands the hidden rows back.
                      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
                      padding: const EdgeInsets.symmetric(vertical: 6),
                      children: [
                        if (widget.onPickDefault != null && _query.trim().isEmpty)
                          InkWell(
                            onTap: widget.onPickDefault,
                            child: Padding(
                              padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
                              child: Row(
                                children: [
                                  Container(
                                    width: 34,
                                    height: 34,
                                    alignment: Alignment.center,
                                    decoration: BoxDecoration(
                                      color: AppColors.brandSoft,
                                      borderRadius: BorderRadius.circular(10),
                                    ),
                                    child: const Icon(Icons.auto_awesome, size: 18, color: AppColors.brand),
                                  ),
                                  const SizedBox(width: 12),
                                  const Expanded(
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          '默认模型（跟随 PC 设置）',
                                          style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600),
                                        ),
                                        SizedBox(height: 2),
                                        Text(
                                          '使用电脑端当前配置的默认模型',
                                          style: TextStyle(fontSize: 11, color: AppColors.textMuted),
                                        ),
                                      ],
                                    ),
                                  ),
                                  const Icon(Icons.chevron_right, size: 18, color: AppColors.textMuted),
                                ],
                              ),
                            ),
                          ),
                        for (final m in visibleModels)
                          _modelRow(
                            context,
                            m,
                            isCurrent: isCurrent(m),
                            isDefault: isDefault(m),
                          ),
                      ],
                    ),
            ),
          ],
        ),
      ),
      ),
    );
  }

  Widget _modelRow(
    BuildContext context,
    Map<String, dynamic> m, {
    required bool isCurrent,
    required bool isDefault,
  }) {
    final provider = m['provider'] as String? ?? '';
    final hue = provider.hashCode.abs() % 360;
    final avatarBg = HSLColor.fromAHSL(1, hue.toDouble(), 0.4, 0.94).toColor();
    final avatarFg = HSLColor.fromAHSL(1, hue.toDouble(), 0.5, 0.36).toColor();
    final label = (m['name'] as String?)?.trim().isNotEmpty == true
        ? m['name'] as String
        : (m['id'] as String? ?? '');
    final initial = label.isEmpty ? '?' : label.substring(0, 1).toUpperCase();
    return InkWell(
      onTap: isCurrent ? null : () => widget.onPick(provider, m['id'] as String, context),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
        child: Row(
          children: [
            Container(
              width: 34,
              height: 34,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: avatarBg, borderRadius: BorderRadius.circular(10)),
              child: Text(
                initial,
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: avatarFg),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: isCurrent ? FontWeight.w700 : FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '$provider / ${m['id']}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 11, color: AppColors.textMuted),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 8),
            if (isCurrent)
              const Icon(Icons.check_circle, size: 20, color: AppColors.brand)
            else if (isDefault)
              const StatusBadge(
                label: '默认',
                foreground: AppColors.success,
                background: AppColors.successBg,
              )
            else
              const SizedBox(width: 20),
          ],
        ),
      ),
    );
  }
}
