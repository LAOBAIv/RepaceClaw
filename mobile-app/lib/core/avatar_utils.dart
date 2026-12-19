import 'dart:typed_data';

/// 账号头像前端约束（最终仍以服务端校验为准）。
const int kAvatarMaxBytes = 2 * 1024 * 1024;

const Set<String> _avatarExtensions = <String>{'jpg', 'jpeg', 'png', 'webp'};
const Set<String> _avatarMimeTypes = <String>{
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
};

/// 选中的头像文件。超过 2MB 时 [pickAvatar] 可不读取 bytes，只带 [size] 返回，
/// 由 [validateAvatarFile] 给出前端提示，避免大文件占内存。
class AvatarPickedFile {
  AvatarPickedFile({
    required this.filename,
    required Uint8List bytes,
    this.mimeType,
  }) : bytes = bytes,
       size = bytes.length;

  AvatarPickedFile.oversized({
    required this.filename,
    required this.size,
    this.mimeType,
  }) : bytes = Uint8List(0);

  final String filename;
  final String? mimeType;
  final Uint8List bytes;
  final int size;
}

typedef AvatarPickCallback = Future<AvatarPickedFile?> Function();

String avatarExtensionOf(String filename) {
  final String name = filename.trim();
  final int dot = name.lastIndexOf('.');
  if (dot < 0 || dot == name.length - 1) {
    return '';
  }
  return name.substring(dot + 1).toLowerCase();
}

bool _isAllowedExtension(String filename) =>
    _avatarExtensions.contains(avatarExtensionOf(filename));

bool _isAllowedMime(String? mimeType) {
  if (mimeType == null || mimeType.trim().isEmpty) {
    return true;
  }
  return _avatarMimeTypes.contains(mimeType.trim().toLowerCase());
}

/// 返回空串表示通过，否则返回面向用户的中文错误。
String validateAvatarFile(AvatarPickedFile file) {
  if (!_isAllowedExtension(file.filename) || !_isAllowedMime(file.mimeType)) {
    return '仅支持 JPG、PNG、WebP 格式的图片';
  }
  if (file.size > kAvatarMaxBytes) {
    return '图片大小不能超过 2MB';
  }
  if (file.size <= 0 || file.bytes.isEmpty) {
    return '文件为空';
  }
  return '';
}

/// 推断用于 multipart 的 Content-Type。
String avatarMimeTypeFor(String filename, String? mimeType) {
  final String raw = (mimeType ?? '').trim().toLowerCase();
  if (raw == 'image/jpg' || raw == 'image/jpeg') {
    return 'image/jpeg';
  }
  if (raw == 'image/png' || raw == 'image/webp') {
    return raw;
  }
  switch (avatarExtensionOf(filename)) {
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'jpg':
    case 'jpeg':
    default:
      return 'image/jpeg';
  }
}

/// 服务端 `avatar_url` 可能是同源相对路径，展示前按当前控制面基址补全。
String resolveAvatarUrl(String baseUrl, String raw) {
  final String value = raw.trim();
  if (value.isEmpty) {
    return '';
  }
  final Uri? uri = Uri.tryParse(value);
  if (uri != null && (uri.scheme == 'http' || uri.scheme == 'https')) {
    return value;
  }
  String base = baseUrl.trim();
  while (base.endsWith('/')) {
    base = base.substring(0, base.length - 1);
  }
  if (base.isEmpty) {
    return value;
  }
  return value.startsWith('/') ? '$base$value' : '$base/$value';
}