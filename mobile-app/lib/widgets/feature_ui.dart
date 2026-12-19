import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/feature_models.dart';
import '../theme/app_theme.dart';

/// 统一把接口异常转成真实错误文本（保留 HTTP 状态码）。
String featureErrorText(Object error) {
  if (error is ApiException) {
    if (error.statusCode != null) {
      return 'HTTP ${error.statusCode} · ${error.message}';
    }
    return error.message;
  }
  return error.toString();
}

String featureFmtTime(String? raw) {
  if (raw == null || raw.isEmpty) {
    return '—';
  }
  final DateTime? at = parseFeatureTime(raw);
  if (at == null) {
    return raw;
  }
  String two(int v) => v.toString().padLeft(2, '0');
  return '${at.year}-${two(at.month)}-${two(at.day)} '
      '${two(at.hour)}:${two(at.minute)}';
}

String featureFmtBytes(int? bytes) {
  if (bytes == null) {
    return '—';
  }
  if (bytes < 1024) {
    return '$bytes B';
  }
  if (bytes < 1024 * 1024) {
    return '${(bytes / 1024).toStringAsFixed(1)} KB';
  }
  if (bytes < 1024 * 1024 * 1024) {
    return '${(bytes / 1024 / 1024).toStringAsFixed(1)} MB';
  }
  return '${(bytes / 1024 / 1024 / 1024).toStringAsFixed(2)} GB';
}

const Map<String, String> kDataKindLabels = <String, String>{
  'file': '文件',
  'knowledge': '知识',
  'tool_output': '工具产物',
};

const Map<String, String> kVisibilityLabels = <String, String>{
  'private': '仅本人',
  'dept': '本部门',
  'dept_tree': '部门树',
  'custom': '自定义授权',
  'tenant': '全租户',
};

String dataKindLabel(String kind) => kDataKindLabels[kind] ?? kind;
String visibilityLabel(String value) => kVisibilityLabels[value] ?? value;

/// 功能页统一外壳：整屏页面 + 标准返回键（pop 回会话页，不销毁底层状态）。
///
/// [compact] 用于设置类二级页：顶栏内容高度 48px（由 AppBar 自动叠加系统
/// 顶部安全区），返回键 48×48、标题区 40px 高、操作按钮 ≥40×40，正文从
/// 顶栏下方独立滚动；未开启时保持其它功能页原 56px 顶栏不变。
class FeatureScaffold extends StatelessWidget {
  const FeatureScaffold({
    super.key,
    required this.title,
    required this.body,
    this.subtitle,
    this.actions = const <Widget>[],
    this.compact = false,
  });

  static const double compactToolbarHeight = 48;
  static const double compactTitleAreaHeight = 40;

  final String title;
  final String? subtitle;
  final Widget body;
  final List<Widget> actions;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final Widget titleWidget = Column(
      mainAxisSize: MainAxisSize.min,
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        Text(
          title,
          style: AppText.t16,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        if (subtitle != null)
          Text(
            subtitle!,
            style: AppText.t11.copyWith(color: AppColors.text3),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
      ],
    );
    return Scaffold(
      backgroundColor: AppColors.bg,
      appBar: AppBar(
        toolbarHeight: compact ? compactToolbarHeight : null,
        leading: IconButton(
          key: const ValueKey<String>('feature-back'),
          tooltip: '返回聊天',
          onPressed: () => Navigator.of(context).maybePop(),
          icon: const Icon(Icons.arrow_back_ios_new, size: 18),
        ),
        title: compact
            ? SizedBox(
                key: const ValueKey<String>('feature-title'),
                height: compactTitleAreaHeight,
                child: Center(child: titleWidget),
              )
            : titleWidget,
        actions: actions,
      ),
      body: SafeArea(top: false, child: body),
    );
  }
}

class FeatureCard extends StatelessWidget {
  const FeatureCard({
    super.key,
    this.title,
    this.trailing,
    required this.child,
    this.padding = const EdgeInsets.all(14),
  });

  final String? title;
  final Widget? trailing;
  final Widget child;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: AppGap.x3),
      padding: padding,
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(AppRadius.card),
        border: Border.all(color: AppColors.line, width: 0.5),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (title != null) ...[
            Row(
              children: [
                Expanded(child: Text(title!, style: AppText.t15s)),
                ?trailing,
              ],
            ),
            const SizedBox(height: AppGap.x2),
          ],
          child,
        ],
      ),
    );
  }
}

class FeatureErrorBox extends StatelessWidget {
  const FeatureErrorBox({
    super.key,
    required this.text,
    this.onRetry,
    this.retryKey,
  });

  final String text;
  final VoidCallback? onRetry;
  final Key? retryKey;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: AppGap.x2),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: AppColors.surfaceSunken,
        borderRadius: BorderRadius.circular(AppRadius.row),
        border: Border.all(color: AppColors.line, width: 0.5),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          const Icon(Icons.error_outline, size: 18, color: AppColors.danger),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              style: AppText.t13.copyWith(color: AppColors.danger),
            ),
          ),
          if (onRetry != null)
            TextButton(
              key: retryKey,
              onPressed: onRetry,
              child: const Text('重试', style: AppText.t13),
            ),
        ],
      ),
    );
  }
}

class FeatureBanner extends StatelessWidget {
  const FeatureBanner({super.key, required this.text, this.isError = false});

  final String text;
  final bool isError;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: AppGap.x2),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
      decoration: BoxDecoration(
        color: AppColors.surfaceSunken,
        borderRadius: BorderRadius.circular(AppRadius.row),
        border: Border.all(color: AppColors.line, width: 0.5),
      ),
      child: Text(
        text,
        style: AppText.t13.copyWith(
          color: isError ? AppColors.danger : AppColors.text,
        ),
      ),
    );
  }
}

class FeatureBadge extends StatelessWidget {
  const FeatureBadge({super.key, required this.text, this.tone = 'neutral'});

  final String text;

  /// ok / error / neutral
  final String tone;

  @override
  Widget build(BuildContext context) {
    final Color dot = tone == 'ok'
        ? AppColors.online
        : tone == 'error'
        ? AppColors.danger
        : AppColors.offline;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: AppColors.surfaceSunken,
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 6,
            height: 6,
            decoration: BoxDecoration(shape: BoxShape.circle, color: dot),
          ),
          const SizedBox(width: 5),
          Text(text, style: AppText.t11.copyWith(color: AppColors.text2)),
        ],
      ),
    );
  }
}

class FeatureSectionEmpty extends StatelessWidget {
  const FeatureSectionEmpty({
    super.key,
    required this.text,
    this.loading = false,
  });

  final String text;
  final bool loading;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 18),
      child: Center(
        child: loading
            ? const SizedBox(
                width: 22,
                height: 22,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            : Text(
                text,
                textAlign: TextAlign.center,
                style: AppText.t13.copyWith(color: AppColors.text3),
              ),
      ),
    );
  }
}

class FeatureActionButton extends StatelessWidget {
  const FeatureActionButton({
    super.key,
    required this.label,
    required this.onPressed,
    this.danger = false,
  });

  final String label;
  final VoidCallback? onPressed;
  final bool danger;

  @override
  Widget build(BuildContext context) {
    return TextButton(
      onPressed: onPressed,
      style: TextButton.styleFrom(
        minimumSize: const Size(0, 32),
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        foregroundColor: danger ? AppColors.danger : AppColors.text,
      ),
      child: Text(
        label,
        style: AppText.t13.copyWith(
          color: onPressed == null
              ? AppColors.text3
              : danger
              ? AppColors.danger
              : AppColors.text,
        ),
      ),
    );
  }
}
