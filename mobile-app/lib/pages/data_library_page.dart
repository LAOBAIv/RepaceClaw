import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import '../core/api_client.dart';
import '../core/feature_models.dart';
import '../core/file_transfer.dart';
import '../theme/app_theme.dart';
import '../widgets/feature_ui.dart';

typedef PickUploadFileCallback = Future<PickedUploadFile?> Function();
typedef SaveDownloadFileCallback =
    Future<String?> Function(String name, Uint8List bytes, String? mimeType);

/// 资料库：真实列表、搜索筛选、上传、预览/下载、编辑标签与可见范围、删除。
class DataLibraryPage extends StatefulWidget {
  const DataLibraryPage({
    super.key,
    required this.client,
    this.onPickFile,
    this.onSaveFile,
  });

  final ApiClient client;
  final PickUploadFileCallback? onPickFile;
  final SaveDownloadFileCallback? onSaveFile;

  @override
  State<DataLibraryPage> createState() => _DataLibraryPageState();
}

class _DataLibraryPageState extends State<DataLibraryPage> {
  final TextEditingController _searchCtrl = TextEditingController();
  Timer? _debounce;

  List<DataObjectInfo> _items = const <DataObjectInfo>[];
  int _total = 0;
  bool _loading = true;
  String? _error;
  String _query = '';
  String _kindFilter = '';
  String _visibilityFilter = '';
  static const String _unboundFilter = '__unbound__';
  /// ''=全部，[_unboundFilter]=未绑定，其余为真实 session_id。
  String _sessionFilter = '';

  String _uploadKind = 'file';
  String _uploadVisibility = 'private';
  bool _uploading = false;

  String? _busyId;
  String? _editingId;
  String? _confirmDeleteId;
  String? _actionError;
  String? _message;

  final TextEditingController _editTitleCtrl = TextEditingController();
  final TextEditingController _editTagsCtrl = TextEditingController();
  String _editVisibility = 'private';
  bool _savingEdit = false;

  @override
  void initState() {
    super.initState();
    _loadData();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _searchCtrl.dispose();
    _editTitleCtrl.dispose();
    _editTagsCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadData() async {
    if (mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final DataListResult result = await widget.client.fetchDataObjects(
        q: _query,
        kind: _kindFilter,
      );
      if (!mounted) {
        return;
      }
      final Set<String> sessionIds = result.items
          .map((DataObjectInfo e) => (e.sessionId ?? '').trim())
          .where((String e) => e.isNotEmpty)
          .toSet();
      setState(() {
        _items = result.items;
        _total = result.total;
        _loading = false;
        if (_sessionFilter.isNotEmpty &&
            _sessionFilter != _unboundFilter &&
            !sessionIds.contains(_sessionFilter)) {
          _sessionFilter = '';
        }
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _items = const <DataObjectInfo>[];
        _total = 0;
        _error = featureErrorText(e);
        _loading = false;
      });
    }
  }

  void _onSearchChanged(String value) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 280), () {
      if (!mounted) {
        return;
      }
      _query = value;
      _confirmDeleteId = null;
      _loadData();
    });
  }

  Future<void> _pickAndUpload() async {
    if (_uploading) {
      return;
    }
    setState(() {
      _actionError = null;
      _message = null;
      _confirmDeleteId = null;
    });
    PickedUploadFile? picked;
    try {
      picked = await (widget.onPickFile ?? FileTransferChannel.pickFile)();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '选择文件失败：${featureErrorText(e)}');
      }
      return;
    }
    if (picked == null || !mounted) {
      return;
    }
    setState(() => _uploading = true);
    try {
      final String uploadSessionId =
        _sessionFilter.isNotEmpty && _sessionFilter != _unboundFilter
        ? _sessionFilter
        : '';
      await widget.client.uploadDataObject(
        filename: picked.name,
        bytes: picked.bytes,
        mimeType: picked.mimeType,
        title: picked.name,
        kind: _uploadKind,
        visibility: _uploadVisibility,
        sessionId: uploadSessionId.isEmpty ? null : uploadSessionId,
      );
      if (!mounted) {
        return;
      }
      setState(() => _message = '已上传 ${picked!.name}');
      await _loadData();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '上传失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _uploading = false);
      }
    }
  }

  bool _isTextMime(String mime, String name) {
    final String m = mime.toLowerCase().split(';').first.trim();
    if (m.startsWith('text/') ||
        m == 'application/json' ||
        m.contains('xml') ||
        m.contains('javascript') ||
        m == 'application/x-yaml') {
      return true;
    }
    final String lower = name.toLowerCase();
    return lower.endsWith('.txt') ||
        lower.endsWith('.md') ||
        lower.endsWith('.json') ||
        lower.endsWith('.csv') ||
        lower.endsWith('.log') ||
        lower.endsWith('.yaml') ||
        lower.endsWith('.yml') ||
        lower.endsWith('.xml');
  }

  Future<DataDownload?> _downloadObject(
    DataObjectInfo item, {
    bool showMessage = true,
  }) async {
    if (_busyId != null) {
      return null;
    }
    setState(() {
      _busyId = item.id;
      _actionError = null;
      if (showMessage) {
        _message = null;
      }
      _confirmDeleteId = null;
    });
    try {
      final DataDownload downloaded =
          await widget.client.downloadDataObject(item.id);
      if (!mounted) {
        return downloaded;
      }
      setState(() => _busyId = null);
      if (showMessage) {
        final String? saved = await (widget.onSaveFile ??
            (String name, Uint8List bytes, String? mime) =>
                FileTransferChannel.saveFile(name, bytes, mimeType: mime))(
          downloaded.filename,
          downloaded.bytes,
          downloaded.contentType.isEmpty ? item.mime : downloaded.contentType,
        );
        if (!mounted) {
          return downloaded;
        }
        setState(() {
          _message = saved == null || saved.isEmpty
              ? '已下载 ${downloaded.filename}（${downloaded.bytes.length} B）'
              : '已保存 ${downloaded.filename} 到 $saved';
        });
      }
      return downloaded;
    } catch (e) {
      if (mounted) {
        setState(() {
          _busyId = null;
          _actionError = '下载失败：${featureErrorText(e)}';
        });
      }
      return null;
    }
  }

  Future<void> _preview(DataObjectInfo item) async {
    final DataDownload? downloaded = await _downloadObject(
      item,
      showMessage: false,
    );
    if (downloaded == null || !mounted) {
      return;
    }
    final String mime = downloaded.contentType.isEmpty
        ? (item.mime ?? '')
        : downloaded.contentType;
    final bool isText = _isTextMime(mime, downloaded.filename);
    final bool isImage = mime.toLowerCase().startsWith('image/');
    await showDialog<void>(
      context: context,
      builder: (BuildContext dialogContext) {
        Widget content;
        if (isText) {
          content = SingleChildScrollView(
            child: SelectableText(
              utf8.decode(downloaded.bytes, allowMalformed: true),
              key: const ValueKey<String>('data-preview-text'),
              style: AppText.t13.copyWith(color: AppColors.text),
            ),
          );
        } else if (isImage) {
          content = SingleChildScrollView(
            child: Image.memory(
              downloaded.bytes,
              key: const ValueKey<String>('data-preview-image'),
              fit: BoxFit.contain,
              errorBuilder: (BuildContext _, Object _, StackTrace? _) => Text(
                '图片解码失败，可点击下载保存后查看',
                style: AppText.t13.copyWith(color: AppColors.text2),
              ),
            ),
          );
        } else {
          content = Text(
            '此类型（${mime.isEmpty ? '未知类型' : mime}）暂不支持内嵌预览，'
            '大小 ${featureFmtBytes(downloaded.bytes.length)}，可关闭后点击下载保存。',
            style: AppText.t13.copyWith(color: AppColors.text2),
          );
        }
        return AlertDialog(
          title: Text(
            item.title,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
          content: SizedBox(
            width: double.maxFinite,
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 420),
              child: content,
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: const Text('关闭'),
            ),
          ],
        );
      },
    );
  }

  void _openEdit(DataObjectInfo item) {
    setState(() {
      _editingId = item.id;
      _editTitleCtrl.text = item.title;
      _editTagsCtrl.text = item.tags.join(', ');
      _editVisibility = item.visibility;
      _actionError = null;
      _message = null;
      _confirmDeleteId = null;
    });
  }

  Future<void> _saveEdit(DataObjectInfo item) async {
    final String title = _editTitleCtrl.text.trim();
    if (title.isEmpty) {
      setState(() => _actionError = '标题不能为空');
      return;
    }
    if (_savingEdit) {
      return;
    }
    setState(() {
      _savingEdit = true;
      _actionError = null;
      _message = null;
    });
    try {
      final List<String> tags = _editTagsCtrl.text
          .split(RegExp(r'[,，\s]+'))
          .map((String e) => e.trim())
          .where((String e) => e.isNotEmpty)
          .toList(growable: false);
      await widget.client.patchDataObject(
        item.id,
        title: title,
        tags: tags,
        visibility: _editVisibility,
      );
      if (!mounted) {
        return;
      }
      setState(() {
        _message = '资料已更新';
        _editingId = null;
      });
      await _loadData();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '保存失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _savingEdit = false);
      }
    }
  }

  Future<void> _delete(DataObjectInfo item) async {
    if (_confirmDeleteId != item.id) {
      setState(() {
        _confirmDeleteId = item.id;
        _actionError = null;
        _message = null;
      });
      return;
    }
    if (_busyId != null) {
      return;
    }
    setState(() {
      _busyId = item.id;
      _confirmDeleteId = null;
      _actionError = null;
      _message = null;
    });
    try {
      await widget.client.deleteDataObject(item.id);
      if (!mounted) {
        return;
      }
      setState(() => _message = '已删除 ${item.title}');
      await _loadData();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '删除失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _busyId = null);
      }
    }
  }

  Future<void> _unbind(DataObjectInfo item) async {
    final String sid = (item.sessionId ?? '').trim();
    if (sid.isEmpty || _busyId != null) {
      return;
    }
    setState(() {
      _busyId = item.id;
      _actionError = null;
      _message = null;
      _confirmDeleteId = null;
    });
    try {
      await widget.client.unbindSessionFile(sid, item.id);
      if (!mounted) {
        return;
      }
      final String title = item.sessionTitle ?? sid;
      setState(() => _message = '已从会话「$title」移除「${item.title}」');
      await _loadData();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = '解绑失败：${featureErrorText(e)}');
      }
    } finally {
      if (mounted) {
        setState(() => _busyId = null);
      }
    }
  }

  List<String> _kindOptions() {
    final List<String> values = <String>[
      ...kDataKindLabels.keys,
      ..._items.map((DataObjectInfo e) => e.kind),
    ];
    return values.where((String e) => e.isNotEmpty).toSet().toList();
  }

  List<String> _visibilityOptions() {
    final List<String> values = <String>[
      ...kVisibilityLabels.keys,
      ..._items.map((DataObjectInfo e) => e.visibility),
    ];
    return values.where((String e) => e.isNotEmpty).toSet().toList();
  }

  @override
  Widget build(BuildContext context) {
    final List<DataObjectInfo> afterVisibility = _visibilityFilter.isEmpty
        ? _items
        : _items
              .where((DataObjectInfo e) => e.visibility == _visibilityFilter)
              .toList(growable: false);
    final List<DataObjectInfo> visible = afterVisibility.where((
      DataObjectInfo e,
    ) {
      final String owner = (e.sessionId ?? '').trim();
      if (_sessionFilter.isEmpty) {
        return true;
      }
      if (_sessionFilter == _unboundFilter) {
        return owner.isEmpty;
      }
      return owner == _sessionFilter;
    }).toList(growable: false);
    final Map<String, String> sessionTitles = <String, String>{};
    final Map<String, int> sessionCounts = <String, int>{};
    int unboundCount = 0;
    for (final DataObjectInfo item in afterVisibility) {
      final String owner = (item.sessionId ?? '').trim();
      if (owner.isEmpty) {
        unboundCount += 1;
        continue;
      }
      sessionCounts[owner] = (sessionCounts[owner] ?? 0) + 1;
      final String title = (item.sessionTitle ?? '').trim();
      if (title.isNotEmpty || !sessionTitles.containsKey(owner)) {
        sessionTitles[owner] = title.isEmpty ? owner : title;
      }
    }
    final List<String> kinds = _kindOptions();
    final List<String> visibilities = _visibilityOptions();
    if (_kindFilter.isNotEmpty && !kinds.contains(_kindFilter)) {
      kinds.add(_kindFilter);
    }
    if (_uploadKind.isNotEmpty && !kinds.contains(_uploadKind)) {
      kinds.add(_uploadKind);
    }
    if (_uploadVisibility.isNotEmpty && !visibilities.contains(_uploadVisibility)) {
      visibilities.add(_uploadVisibility);
    }
    if (_editVisibility.isNotEmpty && !visibilities.contains(_editVisibility)) {
      visibilities.add(_editVisibility);
    }

    return FeatureScaffold(
      key: const ValueKey<String>('feature-data'),
      title: '文件管理',
      subtitle: '按会话查看与管理文件',
      actions: [
        IconButton(
          key: const ValueKey<String>('data-refresh'),
          tooltip: '刷新',
          onPressed: _loadData,
          icon: const Icon(Icons.refresh),
        ),
      ],
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 32),
        children: [
          FeatureCard(
            title: '上传资料',
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: InputDecorator(
                        decoration: const InputDecoration(
                          labelText: '类型',
                          isDense: true,
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<String>(
                            key: const ValueKey<String>('data-upload-kind'),
                            isExpanded: true,
                            value: _uploadKind,
                            items: kinds
                                .map(
                                  (String kind) => DropdownMenuItem<String>(
                                    value: kind,
                                    child: Text(dataKindLabel(kind)),
                                  ),
                                )
                                .toList(),
                            onChanged: (String? value) {
                              if (value != null) {
                                setState(() => _uploadKind = value);
                              }
                            },
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: AppGap.x2),
                    Expanded(
                      child: InputDecorator(
                        decoration: const InputDecoration(
                          labelText: '可见范围',
                          isDense: true,
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<String>(
                            key: const ValueKey<String>('data-upload-visibility'),
                            isExpanded: true,
                            value: _uploadVisibility,
                            items: visibilities
                                .map(
                                  (String value) => DropdownMenuItem<String>(
                                    value: value,
                                    child: Text(
                                      visibilityLabel(value),
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                )
                                .toList(),
                            onChanged: (String? value) {
                              if (value != null) {
                                setState(() => _uploadVisibility = value);
                              }
                            },
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: AppGap.x3),
                SizedBox(
                  width: double.infinity,
                  child: OutlinedButton.icon(
                    key: const ValueKey<String>('data-upload-pick'),
                    onPressed: _uploading ? null : _pickAndUpload,
                    icon: const Icon(Icons.upload_file_outlined, size: 18),
                    label: Text(_uploading ? '上传中…' : '选择文件并上传'),
                  ),
                ),
              ],
            ),
          ),
          FeatureCard(
            title: '搜索与筛选',
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                TextField(
                  key: const ValueKey<String>('data-search'),
                  controller: _searchCtrl,
                  onChanged: _onSearchChanged,
                  textInputAction: TextInputAction.search,
                  decoration: InputDecoration(
                    hintText: '搜索标题或标签',
                    prefixIcon: const Icon(Icons.search, size: 20),
                    suffixIcon: _searchCtrl.text.isEmpty
                        ? null
                        : IconButton(
                            tooltip: '清空搜索',
                            onPressed: () {
                              _searchCtrl.clear();
                              _onSearchChanged('');
                            },
                            icon: const Icon(Icons.close, size: 18),
                          ),
                  ),
                ),
                const SizedBox(height: AppGap.x3),
                Row(
                  children: [
                    Expanded(
                      child: InputDecorator(
                        decoration: const InputDecoration(
                          labelText: '类型筛选',
                          isDense: true,
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<String>(
                            key: const ValueKey<String>('data-kind-filter'),
                            isExpanded: true,
                            value: _kindFilter,
                            items: <DropdownMenuItem<String>>[
                              const DropdownMenuItem<String>(
                                value: '',
                                child: Text('全部类型'),
                              ),
                              for (final String kind in kinds)
                                DropdownMenuItem<String>(
                                  value: kind,
                                  child: Text(
                                    dataKindLabel(kind),
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ),
                            ],
                            onChanged: (String? value) {
                              setState(() {
                                _kindFilter = value ?? '';
                                _confirmDeleteId = null;
                              });
                              _loadData();
                            },
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: AppGap.x2),
                    Expanded(
                      child: InputDecorator(
                        decoration: const InputDecoration(
                          labelText: '可见范围',
                          isDense: true,
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<String>(
                            key: const ValueKey<String>('data-vis-filter'),
                            isExpanded: true,
                            value: _visibilityFilter,
                            items: <DropdownMenuItem<String>>[
                              const DropdownMenuItem<String>(
                                value: '',
                                child: Text('全部范围'),
                              ),
                              for (final String value in visibilities)
                                DropdownMenuItem<String>(
                                  value: value,
                                  child: Text(
                                    visibilityLabel(value),
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ),
                            ],
                            onChanged: (String? value) {
                              setState(() {
                                _visibilityFilter = value ?? '';
                                _confirmDeleteId = null;
                              });
                            },
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          FeatureCard(
            title: '按会话管理',
            child: Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                _sessionChip(
                  chipKey: const ValueKey<String>('data-session-filter-all'),
                  label: '全部 (${afterVisibility.length})',
                  selected: _sessionFilter.isEmpty,
                  onTap: () => setState(() => _sessionFilter = ''),
                ),
                _sessionChip(
                  chipKey: const ValueKey<String>('data-session-filter-unbound'),
                  label: '未绑定 ($unboundCount)',
                  selected: _sessionFilter == _unboundFilter,
                  onTap: () => setState(() => _sessionFilter = _unboundFilter),
                ),
                for (final String sid in sessionCounts.keys)
                  _sessionChip(
                    chipKey: ValueKey<String>('data-session-filter-session-$sid'),
                    label: '${sessionTitles[sid] ?? sid} '
                        '(${sessionCounts[sid] ?? 0})',
                    selected: _sessionFilter == sid,
                    onTap: () => setState(() => _sessionFilter = sid),
                  ),
              ],
            ),
          ),
          if (_message != null) FeatureBanner(text: _message!),
          if (_actionError != null)
            FeatureErrorBox(
              text: _actionError!,
              onRetry: _loadData,
              retryKey: const ValueKey<String>('data-action-retry'),
            ),
          FeatureCard(
            title: '资料列表',
            trailing: _loading
                ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Text(
                    '显示 ${visible.length} / 共 $_total',
                    style: AppText.t12,
                  ),
            child: _buildList(visible, visibilities),
          ),
        ],
      ),
    );
  }

  Widget _sessionChip({
    required Key chipKey,
    required String label,
    required bool selected,
    required VoidCallback onTap,
  }) {
    return InkWell(
      key: chipKey,
      onTap: onTap,
      borderRadius: BorderRadius.circular(AppRadius.pill),
      child: Container(
        constraints: const BoxConstraints(maxWidth: 240),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: selected ? AppColors.surfaceSunken : AppColors.surface,
          borderRadius: BorderRadius.circular(AppRadius.pill),
          border: Border.all(
            color: selected ? AppColors.text2 : AppColors.line,
            width: 0.5,
          ),
        ),
        child: Text(
          label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: AppText.mixed(
            AppText.t12.copyWith(
              color: AppColors.text,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildList(
    List<DataObjectInfo> visible,
    List<String> visibilities,
  ) {
    if (_error != null) {
      return FeatureErrorBox(
        key: const ValueKey<String>('data-error'),
        text: '资料读取失败：$_error',
        onRetry: _loadData,
        retryKey: const ValueKey<String>('data-retry'),
      );
    }
    if (visible.isEmpty) {
      return FeatureSectionEmpty(
        text: _items.isEmpty ? '暂无资料' : '当前筛选条件下暂无资料',
        loading: _loading,
      );
    }
    final List<String> sessionOrder = <String>[];
    final Map<String, String> titles = <String, String>{};
    final Map<String, List<DataObjectInfo>> grouped =
        <String, List<DataObjectInfo>>{};
    final List<DataObjectInfo> unbound = <DataObjectInfo>[];
    for (final DataObjectInfo item in visible) {
      final String owner = (item.sessionId ?? '').trim();
      if (owner.isEmpty) {
        unbound.add(item);
        continue;
      }
      if (!grouped.containsKey(owner)) {
        sessionOrder.add(owner);
        grouped[owner] = <DataObjectInfo>[];
      }
      grouped[owner]!.add(item);
      final String title = (item.sessionTitle ?? '').trim();
      if (title.isNotEmpty || !titles.containsKey(owner)) {
        titles[owner] = title.isEmpty ? owner : title;
      }
    }
    final List<Widget> children = <Widget>[];
    for (final String sid in sessionOrder) {
      final List<DataObjectInfo> rows = grouped[sid]!;
      children.add(
        _sessionGroupHeader(
          key: ValueKey<String>('data-session-group-$sid'),
          title: '会话：${titles[sid] ?? sid} (${rows.length})',
          sid: sid,
        ),
      );
      for (final DataObjectInfo item in rows) {
        children.add(_dataRow(item, visibilities));
      }
    }
    if (unbound.isNotEmpty) {
      children.add(
        _sessionGroupHeader(
          key: const ValueKey<String>('data-session-group-unbound'),
          title: '未绑定 (${unbound.length})',
        ),
      );
      for (final DataObjectInfo item in unbound) {
        children.add(_dataRow(item, visibilities));
      }
    }
    return Column(children: children);
  }

  Widget _sessionGroupHeader({
    required Key key,
    required String title,
    String? sid,
  }) {
    return Container(
      key: key,
      margin: const EdgeInsets.only(bottom: AppGap.x2),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: AppColors.surfaceSunken,
        borderRadius: BorderRadius.circular(AppRadius.pill),
        border: Border.all(color: AppColors.line, width: 0.5),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(
            sid == null ? Icons.inbox_outlined : Icons.chat_bubble_outline,
            size: 14,
            color: AppColors.text2,
          ),
          const SizedBox(width: 6),
          Flexible(
            child: Text(
              title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: AppText.mixed(
                AppText.t12.copyWith(
                  color: AppColors.text2,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _dataRow(DataObjectInfo item, List<String> visibilities) {
    final bool busy = _busyId == item.id;
    final bool editing = _editingId == item.id;
    final bool confirm = _confirmDeleteId == item.id;
    final String owner = (item.sessionId ?? '').trim();
    final String ownerLabel = owner.isEmpty
        ? '未绑定'
        : ((item.sessionTitle ?? '').trim().isEmpty
              ? owner
              : item.sessionTitle!.trim());
    return Container(
      key: ValueKey<String>('data-row-${item.id}'),
      margin: const EdgeInsets.only(bottom: AppGap.x2),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppColors.eventCard,
        borderRadius: BorderRadius.circular(AppRadius.row),
        border: Border.all(color: AppColors.eventLine, width: 0.5),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  item.title,
                  style: AppText.t15m,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: AppGap.x2),
              FeatureBadge(text: dataKindLabel(item.kind)),
            ],
          ),
          const SizedBox(height: 3),
          Text(
            '${item.id} · ${visibilityLabel(item.visibility)} · '
            '${featureFmtBytes(item.sizeBytes)}'
            '${item.mime == null || item.mime!.isEmpty ? '' : ' · ${item.mime}'}',
            style: AppText.t11.copyWith(color: AppColors.text3),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 3),
          Text(
            '所属会话：$ownerLabel',
            key: ValueKey<String>('data-session-label-${item.id}'),
            style: AppText.t11.copyWith(color: AppColors.text2),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          if (item.tags.isNotEmpty) ...[
            const SizedBox(height: 5),
            Wrap(
              spacing: 6,
              runSpacing: 4,
              children: [
                for (final String tag in item.tags)
                  Text(
                    '#$tag',
                    style: AppText.t11.copyWith(color: AppColors.text2),
                  ),
              ],
            ),
          ],
          const SizedBox(height: AppGap.x2),
          Wrap(
            spacing: 2,
            runSpacing: 2,
            children: [
              FeatureActionButton(
                key: ValueKey<String>('data-preview-${item.id}'),
                label: '预览',
                onPressed: busy ? null : () => _preview(item),
              ),
              FeatureActionButton(
                key: ValueKey<String>('data-download-${item.id}'),
                label: '下载',
                onPressed: busy ? null : () => _downloadObject(item),
              ),
              FeatureActionButton(
                key: ValueKey<String>('data-edit-${item.id}'),
                label: editing ? '收起' : '编辑',
                onPressed: busy
                    ? null
                    : () {
                        if (editing) {
                          setState(() => _editingId = null);
                        } else {
                          _openEdit(item);
                        }
                      },
              ),
              if (owner.isNotEmpty)
                FeatureActionButton(
                  key: ValueKey<String>('data-unbind-${item.id}'),
                  label: '从会话移除',
                  onPressed: busy ? null : () => _unbind(item),
                ),
              FeatureActionButton(
                key: ValueKey<String>('data-delete-${item.id}'),
                label: confirm ? '确认删除' : '删除',
                danger: true,
                onPressed: busy ? null : () => _delete(item),
              ),
            ],
          ),
          if (editing)
            Container(
              key: ValueKey<String>('data-edit-form-${item.id}'),
              width: double.infinity,
              margin: const EdgeInsets.only(top: AppGap.x2),
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: AppColors.surface,
                borderRadius: BorderRadius.circular(AppRadius.tile),
                border: Border.all(color: AppColors.line, width: 0.5),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  TextField(
                    key: ValueKey<String>('data-edit-title-${item.id}'),
                    controller: _editTitleCtrl,
                    decoration: const InputDecoration(
                      labelText: '标题',
                      isDense: true,
                    ),
                  ),
                  const SizedBox(height: AppGap.x2),
                  TextField(
                    key: ValueKey<String>('data-edit-tags-${item.id}'),
                    controller: _editTagsCtrl,
                    decoration: const InputDecoration(
                      labelText: '标签（逗号分隔）',
                      hintText: '标签1, 标签2',
                      isDense: true,
                    ),
                  ),
                  const SizedBox(height: AppGap.x2),
                  InputDecorator(
                    decoration: const InputDecoration(
                      labelText: '可见范围',
                      isDense: true,
                    ),
                    child: DropdownButtonHideUnderline(
                      child: DropdownButton<String>(
                        key: ValueKey<String>('data-edit-vis-${item.id}'),
                        isExpanded: true,
                        value: _editVisibility,
                        items: visibilities
                            .map(
                              (String value) => DropdownMenuItem<String>(
                                value: value,
                                child: Text(
                                  visibilityLabel(value),
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                            )
                            .toList(),
                        onChanged: (String? value) {
                          if (value != null) {
                            setState(() => _editVisibility = value);
                          }
                        },
                      ),
                    ),
                  ),
                  const SizedBox(height: AppGap.x2),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.end,
                    children: [
                      TextButton(
                        onPressed: _savingEdit
                            ? null
                            : () => setState(() => _editingId = null),
                        child: const Text('取消'),
                      ),
                      const SizedBox(width: AppGap.x2),
                      FilledButton(
                        key: ValueKey<String>('data-edit-save-${item.id}'),
                        onPressed: _savingEdit ? null : () => _saveEdit(item),
                        child: Text(_savingEdit ? '保存中…' : '保存'),
                      ),
                    ],
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}