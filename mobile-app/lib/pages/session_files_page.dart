import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/feature_models.dart';
import '../core/file_transfer.dart';
import '../theme/app_theme.dart';
import '../widgets/feature_ui.dart';

typedef SessionSaveFileCallback =
    Future<String?> Function(String name, Uint8List bytes, String? mimeType);

/// 「查看文件」：当前会话全部文件的完整管理页。
///
/// 列表始终来自真实 `GET /api/v1/sessions/{id}/files`；每次操作后重新拉取，
/// 不沿用其它会话的缓存，也不提供跨会话文件。
class SessionFilesPage extends StatefulWidget {
  const SessionFilesPage({
    super.key,
    required this.client,
    required this.sessionId,
    this.sessionTitle,
    this.onSaveFile,
  });

  final ApiClient client;
  final String sessionId;
  final String? sessionTitle;
  final SessionSaveFileCallback? onSaveFile;

  @override
  State<SessionFilesPage> createState() => _SessionFilesPageState();
}

class _SessionFilesPageState extends State<SessionFilesPage> {
  List<DataObjectInfo> _files = const <DataObjectInfo>[];
  bool _loading = true;
  String? _error;
  String? _busyId;
  String? _actionError;
  String? _actionMessage;
  String _query = '';
  final TextEditingController _search = TextEditingController();

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final List<DataObjectInfo> files = await widget.client.fetchSessionFiles(
        widget.sessionId,
      );
      if (!mounted) return;
      final List<DataObjectInfo> sorted = List<DataObjectInfo>.from(files)
        ..sort(_byRecent);
      setState(() {
        _files = sorted;
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = featureErrorText(e);
      });
    }
  }

  static int _byRecent(DataObjectInfo a, DataObjectInfo b) {
    final DateTime? da = parseFeatureTime(a.updatedAt ?? a.boundAt ?? a.createdAt);
    final DateTime? db = parseFeatureTime(b.updatedAt ?? b.boundAt ?? b.createdAt);
    if (da == null && db == null) return 0;
    if (da == null) return 1;
    if (db == null) return -1;
    return db.compareTo(da);
  }

  void _notice(String? message, {String? error}) {
    if (!mounted) return;
    setState(() {
      _actionMessage = message;
      _actionError = error;
    });
  }

  Future<DataDownload> _download(DataObjectInfo item) async {
    return widget.client.downloadDataObject(item.id);
  }

  Future<void> _copyText(DataObjectInfo item) async {
    if (_busyId != null) return;
    setState(() {
      _busyId = item.id;
      _actionError = null;
      _actionMessage = null;
    });
    try {
      final DataDownload d = await _download(item);
      final String mime = (d.contentType.isNotEmpty ? d.contentType : (item.mime ?? ''))
          .toLowerCase();
      if (!_isTextual(item, mime, d.bytes)) {
        _notice(null, error: '复制失败：「${item.title}」不是文本文件，无法复制文本内容');
        return;
      }
      String text;
      try {
        text = utf8.decode(d.bytes);
      } catch (_) {
        _notice(null, error: '复制失败：「${item.title}」不是有效的 UTF-8 文本');
        return;
      }
      await Clipboard.setData(ClipboardData(text: text));
      if (!mounted) return;
      _notice('已复制「${item.title}」的文本内容（${text.length} 字符）');
      ScaffoldMessenger.maybeOf(context)
        ?..hideCurrentSnackBar()
        ..showSnackBar(
          const SnackBar(
            content: Text('已复制文本内容'),
            duration: Duration(seconds: 1),
          ),
        );
    } catch (e) {
      _notice(null, error: '复制失败：${featureErrorText(e)}');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  bool _isTextual(DataObjectInfo item, String mime, Uint8List bytes) {
    if (mime.startsWith('text/') ||
        mime.contains('json') ||
        mime.contains('xml') ||
        mime.contains('javascript') ||
        mime.contains('yaml') ||
        mime.contains('x-sh')) {
      return true;
    }
    if (mime.startsWith('image/') ||
        mime.startsWith('audio/') ||
        mime.startsWith('video/') ||
        mime.contains('pdf') ||
        mime.contains('zip') ||
        mime.contains('octet-stream')) {
      return false;
    }
    final String name = (item.filename ?? item.title).toLowerCase();
    const List<String> exts = <String>[
      '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yaml',
      '.yml', '.log', '.dart', '.js', '.ts', '.py', '.java', '.kt', '.html',
      '.css', '.sh', '.bat', '.ps1', '.sql', '.ini', '.conf', '.toml',
    ];
    if (exts.any(name.endsWith)) return true;
    if (bytes.contains(0)) return false;
    try {
      utf8.decode(bytes);
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<void> _downloadAndSave(DataObjectInfo item) async {
    if (_busyId != null) return;
    setState(() {
      _busyId = item.id;
      _actionError = null;
      _actionMessage = null;
    });
    try {
      final DataDownload d = await _download(item);
      final String filename =
          d.filename.trim().isEmpty ? item.title : d.filename.trim();
      final SessionSaveFileCallback save =
          widget.onSaveFile ??
          (String name, Uint8List bytes, String? mime) =>
              FileTransferChannel.saveFile(name, bytes, mimeType: mime);
      final String? saved = await save(
        filename,
        d.bytes,
        d.contentType.isEmpty ? item.mime : d.contentType,
      );
      _notice(
        saved == null || saved.isEmpty
            ? '已下载 $filename（${d.bytes.length} B）'
            : '已保存 $filename 到 $saved',
      );
    } catch (e) {
      _notice(null, error: '下载失败：${featureErrorText(e)}');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  Future<void> _rename(DataObjectInfo item) async {
    final TextEditingController ctl = TextEditingController(text: item.title);
    String? inputError;
    final String? next = await showDialog<String>(
      context: context,
      builder: (BuildContext dialogContext) {
        return StatefulBuilder(
          builder: (BuildContext context, StateSetter setDialogState) {
            return AlertDialog(
              title: const Text('重命名文件'),
              content: TextField(
                key: const ValueKey<String>('session-file-rename-input'),
                controller: ctl,
                autofocus: true,
                style: AppText.t145,
                decoration: InputDecoration(
                  hintText: '输入新的文件名',
                  errorText: inputError,
                ),
              ),
              actions: <Widget>[
                TextButton(
                  onPressed: () => Navigator.of(dialogContext).pop(),
                  child: const Text('取消'),
                ),
                TextButton(
                  key: const ValueKey<String>('session-file-rename-save'),
                  onPressed: () {
                    final String v = ctl.text.trim();
                    if (v.isEmpty) {
                      setDialogState(() => inputError = '文件名不能为空');
                      return;
                    }
                    Navigator.of(dialogContext).pop(v);
                  },
                  child: const Text('保存'),
                ),
              ],
            );
          },
        );
      },
    );
    // 等弹窗退场动画结束再释放，避免路由重建期间复用已释放 controller。
    Future<void>.delayed(const Duration(milliseconds: 400), ctl.dispose);
    if (next == null || next.trim().isEmpty || !mounted) return;
    if (_busyId != null) return;
    setState(() {
      _busyId = item.id;
      _actionError = null;
      _actionMessage = null;
    });
    try {
      await widget.client.patchDataObject(item.id, title: next.trim());
      _notice('已重命名「${item.title}」为「${next.trim()}」');
      await _load();
    } catch (e) {
      _notice(null, error: '重命名失败：${featureErrorText(e)}');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  Future<void> _removeFromSession(DataObjectInfo item) async {
    if (_busyId != null) return;
    setState(() {
      _busyId = item.id;
      _actionError = null;
      _actionMessage = null;
    });
    try {
      await widget.client.unbindSessionFile(widget.sessionId, item.id);
      _notice('已从本会话移除「${item.title}」（文件仍保留在文件管理中）');
      await _load();
    } catch (e) {
      _notice(null, error: '从会话移除失败：${featureErrorText(e)}');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  Future<void> _deleteFile(DataObjectInfo item) async {
    if (_busyId != null) return;
    final bool? yes = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text('删除文件？'),
        content: Text(
          '将永久删除「${item.title}」并解除其会话关联，删除后不可恢复。',
          style: AppText.t13,
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('取消'),
          ),
          TextButton(
            key: ValueKey<String>('session-file-delete-confirm-${item.id}'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            style: TextButton.styleFrom(foregroundColor: AppColors.danger),
            child: const Text('确认删除'),
          ),
        ],
      ),
    );
    if (yes != true || !mounted || _busyId != null) return;
    setState(() {
      _busyId = item.id;
      _actionError = null;
      _actionMessage = null;
    });
    try {
      await widget.client.deleteDataObject(item.id);
      _notice('已删除文件「${item.title}」');
      await _load();
    } catch (e) {
      _notice(null, error: '删除失败：${featureErrorText(e)}');
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  String _typeLabel(DataObjectInfo item) {
    final String filename = (item.filename ?? item.title).toLowerCase();
    final int dot = filename.lastIndexOf('.');
    if (dot >= 0 && dot < filename.length - 1) {
      return filename.substring(dot + 1).toUpperCase();
    }
    final String mime = (item.mime ?? '').trim();
    if (mime.isEmpty) return '文件';
    final int slash = mime.indexOf('/');
    return (slash >= 0 ? mime.substring(slash + 1) : mime).toUpperCase();
  }

  @override
  Widget build(BuildContext context) {
    final String q = _query.trim().toLowerCase();
    final List<DataObjectInfo> visible = q.isEmpty
        ? _files
        : _files
              .where(
                (DataObjectInfo e) =>
                    e.title.toLowerCase().contains(q) ||
                    (e.filename ?? '').toLowerCase().contains(q) ||
                    (e.mime ?? '').toLowerCase().contains(q),
              )
              .toList(growable: false);
    return FeatureScaffold(
      key: const ValueKey<String>('session-files-page'),
      title: '查看文件',
      subtitle:
          '${widget.sessionTitle == null || widget.sessionTitle!.trim().isEmpty ? '当前会话' : widget.sessionTitle!.trim()} · 共 ${_files.length} 个文件',
      actions: <Widget>[
        IconButton(
          key: const ValueKey<String>('session-files-refresh'),
          tooltip: '刷新',
          onPressed: _loading ? null : _load,
          icon: const Icon(Icons.refresh),
        ),
      ],
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: <Widget>[
          FeatureCard(
            title: '本会话文件 (${_files.length})',
            trailing: _loading
                ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : null,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                TextField(
                  key: const ValueKey<String>('session-files-search'),
                  controller: _search,
                  onChanged: (String v) => setState(() => _query = v),
                  style: AppText.t13.copyWith(color: AppColors.text),
                  decoration: InputDecoration(
                    isDense: true,
                    prefixIcon: const Icon(
                      Icons.search,
                      size: 18,
                      color: AppColors.text3,
                    ),
                    hintText: '搜索本会话文件',
                    hintStyle: AppText.t13.copyWith(color: AppColors.text3),
                    filled: true,
                    fillColor: AppColors.surfaceSunken,
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(AppRadius.pill),
                      borderSide: BorderSide.none,
                    ),
                  ),
                ),
                const SizedBox(height: 10),
                if (_actionMessage != null) FeatureBanner(text: _actionMessage!),
                if (_actionError != null)
                  FeatureErrorBox(
                    key: const ValueKey<String>('session-files-action-error'),
                    text: _actionError!,
                  ),
                if (_error != null)
                  FeatureErrorBox(
                    key: const ValueKey<String>('session-files-error'),
                    text: '会话文件读取失败：$_error',
                    onRetry: _load,
                    retryKey: const ValueKey<String>('session-files-retry'),
                  )
                else if (_loading && _files.isEmpty)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 24),
                    child: Center(
                      child: SizedBox(
                        width: 22,
                        height: 22,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                    ),
                  )
                else if (_files.isEmpty)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 20),
                    child: Center(
                      child: Text(
                        '本会话还没有文件；可在输入区「文件」弹层上传并自动绑定到本会话。',
                        key: const ValueKey<String>('session-files-empty'),
                        textAlign: TextAlign.center,
                        style: AppText.t13.copyWith(color: AppColors.text2),
                      ),
                    ),
                  )
                else if (visible.isEmpty)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 20),
                    child: Center(
                      child: Text(
                        '没有匹配的文件',
                        style: AppText.t13.copyWith(color: AppColors.text2),
                      ),
                    ),
                  )
                else
                  Column(
                    children: <Widget>[
                      for (final DataObjectInfo item in visible)
                        _fileRow(item),
                    ],
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _fileRow(DataObjectInfo item) {
    final bool busy = _busyId == item.id;
    return Container(
      key: ValueKey<String>('session-file-row-${item.id}'),
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
      decoration: BoxDecoration(
        color: AppColors.eventCard,
        borderRadius: BorderRadius.circular(AppRadius.row),
        border: Border.all(color: AppColors.line, width: 0.5),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 36,
                height: 36,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: AppColors.surface,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: AppColors.line, width: 0.5),
                ),
                child: const Icon(
                  Icons.insert_drive_file_outlined,
                  size: 20,
                  color: AppColors.text2,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      item.title,
                      key: ValueKey<String>('session-file-title-${item.id}'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.mixed(
                        AppText.t145m.copyWith(fontWeight: FontWeight.w600),
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${_typeLabel(item)} · ${featureFmtBytes(item.sizeBytes)} · '
                      '${featureFmtTime(item.updatedAt ?? item.boundAt ?? item.createdAt)}',
                      key: ValueKey<String>('session-file-meta-${item.id}'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.mixed(
                        AppText.t12.copyWith(color: AppColors.text3),
                      ),
                    ),
                  ],
                ),
              ),
              if (busy)
                const SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
            ],
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: <Widget>[
              _actionBtn(
                key: ValueKey<String>('session-file-copy-${item.id}'),
                icon: Icons.copy_outlined,
                label: '复制',
                onTap: busy ? null : () => _copyText(item),
              ),
              _actionBtn(
                key: ValueKey<String>('session-file-download-${item.id}'),
                icon: Icons.download_outlined,
                label: '下载',
                onTap: busy ? null : () => _downloadAndSave(item),
              ),
              _actionBtn(
                key: ValueKey<String>('session-file-rename-${item.id}'),
                icon: Icons.edit_outlined,
                label: '重命名',
                onTap: busy ? null : () => _rename(item),
              ),
              _actionBtn(
                key: ValueKey<String>('session-file-unbind-${item.id}'),
                icon: Icons.link_off,
                label: '从会话移除',
                onTap: busy ? null : () => _removeFromSession(item),
              ),
              _actionBtn(
                key: ValueKey<String>('session-file-delete-${item.id}'),
                icon: Icons.delete_outline,
                label: '删除',
                danger: true,
                onTap: busy ? null : () => _deleteFile(item),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _actionBtn({
    required Key key,
    required IconData icon,
    required String label,
    required VoidCallback? onTap,
    bool danger = false,
  }) {
    return InkWell(
      key: key,
      onTap: onTap,
      borderRadius: BorderRadius.circular(10),
      child: Container(
        constraints: const BoxConstraints(minHeight: 36),
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
        decoration: BoxDecoration(
          color: AppColors.surface,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: AppColors.line, width: 0.5),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(
              icon,
              size: 15,
              color: danger
                  ? AppColors.danger
                  : (onTap == null ? AppColors.text3 : AppColors.text2),
            ),
            const SizedBox(width: 4),
            Text(
              label,
              style: AppText.mixed(
                AppText.t12.copyWith(
                  color: danger
                      ? AppColors.danger
                      : (onTap == null ? AppColors.text3 : AppColors.text),
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}