import 'dart:io';

import 'package:flutter/services.dart';

/// 文件选择结果：名称 + MIME + 完整字节。
class PickedUploadFile {
  const PickedUploadFile({
    required this.name,
    required this.bytes,
    this.mimeType,
  });

  final String name;
  final Uint8List bytes;
  final String? mimeType;
}

/// 原生保存并回读校验后的结果（存在性、大小、SHA-256）。
class SavedFileResult {
  const SavedFileResult({
    required this.name,
    required this.path,
    this.uri,
    required this.size,
    required this.sha256,
    required this.verified,
  });

  factory SavedFileResult.fromMap(Map<Object?, Object?> raw) {
    return SavedFileResult(
      name: (raw['name'] ?? '').toString(),
      path: (raw['path'] ?? '').toString(),
      uri: raw['uri']?.toString(),
      size: (raw['size'] as num?)?.toInt() ?? -1,
      sha256: (raw['sha256'] ?? '').toString(),
      verified: raw['verified'] == true,
    );
  }

  final String name;
  final String path;
  final String? uri;
  final int size;
  final String sha256;
  final bool verified;

  Map<String, dynamic> toMap() => <String, dynamic>{
    'name': name,
    'path': path,
    'uri': uri,
    'size': size,
    'sha256': sha256,
    'verified': verified,
  };
}

/// Android 原生文件选择 / 保存通道。
///
/// Android 10+ 通过 MediaStore 写入公共下载目录，旧系统回落到应用下载目录；
/// 不额外引入第三方插件，避免改 pubspec 和构建依赖。
class FileTransferChannel {
  const FileTransferChannel._();

  static const MethodChannel _channel = MethodChannel(
    'repaceclaw/mobile/file_transfer',
  );

  static Future<PickedUploadFile?> pickFile() async {
    final Map<Object?, Object?>? raw =
        await _channel.invokeMethod<Map<Object?, Object?>>('pickFile');
    if (raw == null) {
      return null;
    }
    final String path = (raw['path'] ?? '').toString();
    if (path.isEmpty) {
      return null;
    }
    final String name = (raw['name'] ?? '').toString().trim();
    final String mime = (raw['mimeType'] ?? '').toString().trim();
    final Uint8List bytes = await File(path).readAsBytes();
    return PickedUploadFile(
      name: name.isEmpty ? path.split(Platform.pathSeparator).last : name,
      bytes: bytes,
      mimeType: mime.isEmpty ? null : mime,
    );
  }

  static Future<String?> saveFile(
    String name,
    Uint8List bytes, {
    String? mimeType,
  }) async {
    return _channel.invokeMethod<String>('saveFile', <String, dynamic>{
      'name': name,
      'bytes': bytes,
      'mimeType': mimeType ?? 'application/octet-stream',
    });
  }

  /// 保存并要求原生端回读落盘文件，返回真实大小与 SHA-256 供上层复核。
  static Future<SavedFileResult> saveFileVerified(
    String name,
    Uint8List bytes, {
    String? mimeType,
  }) async {
    final Map<Object?, Object?>? raw = await _channel
        .invokeMethod<Map<Object?, Object?>>(
          'saveFileVerified',
          <String, dynamic>{
            'name': name,
            'bytes': bytes,
            'mimeType': mimeType ?? 'application/octet-stream',
          },
        );
    if (raw == null) {
      throw StateError('原生保存通道未返回校验结果');
    }
    return SavedFileResult.fromMap(raw);
  }
}