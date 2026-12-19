import 'dart:typed_data';

import 'package:image_picker/image_picker.dart';

import 'avatar_utils.dart';

/// 默认实现：从系统相册选择一张头像图片。
///
/// 先读文件大小，超过 2MB 不读取字节，交给统一校验提示。
Future<AvatarPickedFile?> pickAvatarFromGallery() async {
  final XFile? file = await ImagePicker().pickImage(
    source: ImageSource.gallery,
    requestFullMetadata: false,
  );
  if (file == null) {
    return null;
  }
  final String name = file.name.trim().isEmpty ? 'avatar' : file.name.trim();
  final int size = await file.length();
  if (size > kAvatarMaxBytes) {
    return AvatarPickedFile.oversized(
      filename: name,
      size: size,
      mimeType: file.mimeType,
    );
  }
  final Uint8List bytes = await file.readAsBytes();
  return AvatarPickedFile(
    filename: name,
    bytes: bytes,
    mimeType: file.mimeType,
  );
}