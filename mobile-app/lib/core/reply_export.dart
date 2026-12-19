import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/services.dart' show PlatformException;

import 'file_transfer.dart';

/// 导出文件的保存通道：名称、UTF-8 字节、MIME → 原生保存并回读校验的结果。
typedef ExportSaveCallback =
    Future<SavedFileResult> Function(
      String name,
      Uint8List bytes,
      String? mimeType,
    );

/// 代码块推导出的文件类型；未识别的语言/内容统一落到 `code.txt`。
enum CodeFileKind { html, css, js, json, python, text }

class ExportVerificationException implements Exception {
  ExportVerificationException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// 把代码块语言标签/内容规范成可落盘的文件名依据。
///
/// 只在语言标签缺失时做保守内容嗅探（完整 HTML 文档、可解析 JSON），
/// 其余未知语言一律 `code.txt`，不凭猜测改扩展名。
CodeFileKind inferCodeFileKind(String language, String code) {
  String lang = language.trim().toLowerCase();
  if (lang.startsWith('language-')) {
    lang = lang.substring('language-'.length);
  }
  switch (lang) {
    case 'html':
    case 'htm':
    case 'xhtml':
    case 'html5':
      return CodeFileKind.html;
    case 'css':
      return CodeFileKind.css;
    case 'js':
    case 'javascript':
    case 'ecmascript':
      return CodeFileKind.js;
    case 'json':
      return CodeFileKind.json;
    case 'python':
    case 'py':
      return CodeFileKind.python;
    case '':
      final String trimmed = code.trimLeft();
      final String low = trimmed.toLowerCase();
      if (low.startsWith('<!doctype html') || low.startsWith('<html')) {
        return CodeFileKind.html;
      }
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          jsonDecode(trimmed);
          return CodeFileKind.json;
        } catch (_) {
          // 不是合法 JSON，按其它代码处理。
        }
      }
      return CodeFileKind.text;
    default:
      return CodeFileKind.text;
  }
}

/// `html → index.html`、`css → style.css`、`js → script.js`、
/// `json → data.json`、`python → main.py`、其它 `code.txt`。
/// 同类代码块第 2 个起追加 `-2`、`-3` 序号，避免互相覆盖。
String codeFileName(CodeFileKind kind, int occurrence) {
  final String base;
  final String ext;
  switch (kind) {
    case CodeFileKind.html:
      base = 'index';
      ext = 'html';
    case CodeFileKind.css:
      base = 'style';
      ext = 'css';
    case CodeFileKind.js:
      base = 'script';
      ext = 'js';
    case CodeFileKind.json:
      base = 'data';
      ext = 'json';
    case CodeFileKind.python:
      base = 'main';
      ext = 'py';
    case CodeFileKind.text:
      base = 'code';
      ext = 'txt';
  }
  final int n = occurrence < 1 ? 1 : occurrence;
  return n == 1 ? '$base.$ext' : '$base-$n.$ext';
}

String codeMimeType(CodeFileKind kind) {
  switch (kind) {
    case CodeFileKind.html:
      return 'text/html';
    case CodeFileKind.css:
      return 'text/css';
    case CodeFileKind.js:
      return 'text/javascript';
    case CodeFileKind.json:
      return 'application/json';
    case CodeFileKind.python:
      return 'text/x-python';
    case CodeFileKind.text:
      return 'text/plain';
  }
}

/// 整条回复导出文件名：`reply-<清洗后的消息 id>.md`，无 id 时用时间戳。
String replyExportFileName({String? sourceId}) {
  String id = (sourceId ?? '').trim();
  id = id.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
  if (id.length > 40) {
    id = id.substring(0, 40);
  }
  if (id.isEmpty) {
    final DateTime now = DateTime.now();
    String two(int v) => v.toString().padLeft(2, '0');
    id =
        '${now.year}${two(now.month)}${two(now.day)}-'
        '${two(now.hour)}${two(now.minute)}${two(now.second)}';
  }
  return 'reply-$id.md';
}

Uint8List utf8Bytes(String text) => Uint8List.fromList(utf8.encode(text));

String exportErrorText(Object error) {
  if (error is ExportVerificationException) {
    return error.message;
  }
  if (error is PlatformException) {
    final String msg = (error.message ?? '').trim();
    return msg.isEmpty ? error.code : msg;
  }
  final String raw = error.toString();
  return raw.startsWith('Exception: ') ? raw.substring(11) : raw;
}

/// 保存字节并要求通道回读确认：存在、大小与 SHA-256 必须全部吻合，
/// 否则抛真实错误，不向用户报假成功。
Future<SavedFileResult> saveExportBytes(
  String name,
  Uint8List bytes,
  String? mimeType, {
  ExportSaveCallback? saver,
}) async {
  final SavedFileResult result = saver != null
      ? await saver(name, bytes, mimeType)
      : await FileTransferChannel.saveFileVerified(
          name,
          bytes,
          mimeType: mimeType,
        );
  final String expected = sha256Hex(bytes);
  if (!result.verified) {
    throw ExportVerificationException('保存通道未确认文件已写入');
  }
  if (result.path.trim().isEmpty) {
    throw ExportVerificationException('保存结果显示文件路径为空');
  }
  if (result.size != bytes.length) {
    throw ExportVerificationException(
      '文件大小校验失败（期望 ${bytes.length} B，实际 ${result.size} B）',
    );
  }
  if (result.sha256.toLowerCase() != expected) {
    throw ExportVerificationException('文件内容 SHA-256 校验失败');
  }
  return result;
}

/// 文本按 UTF-8 原样保存；回复导出与代码块导出共用同一校验路径。
Future<SavedFileResult> saveExportText(
  String name,
  String text,
  String mimeType, {
  ExportSaveCallback? saver,
}) {
  return saveExportBytes(name, utf8Bytes(text), mimeType, saver: saver);
}

/// 纯 Dart SHA-256（FIPS 180-4），避免为单次校验新增第三方依赖。
String sha256Hex(List<int> input) {
  const List<int> k = <int>[
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
    0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
    0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
    0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
    0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
    0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  int rotr(int x, int n) =>
      ((x >> n) | ((x << (32 - n)) & 0xffffffff)) & 0xffffffff;

  final int bitLength = input.length * 8;
  final int padLength = ((56 - (input.length + 1) % 64) + 64) % 64;
  final Uint8List data = Uint8List(input.length + 1 + padLength + 8);
  data.setRange(0, input.length, input);
  data[input.length] = 0x80;
  final int tail = input.length + 1 + padLength;
  final int highBits = (bitLength ~/ 0x100000000) & 0xffffffff;
  final int lowBits = bitLength & 0xffffffff;
  data[tail] = (highBits >> 24) & 0xff;
  data[tail + 1] = (highBits >> 16) & 0xff;
  data[tail + 2] = (highBits >> 8) & 0xff;
  data[tail + 3] = highBits & 0xff;
  data[tail + 4] = (lowBits >> 24) & 0xff;
  data[tail + 5] = (lowBits >> 16) & 0xff;
  data[tail + 6] = (lowBits >> 8) & 0xff;
  data[tail + 7] = lowBits & 0xff;

  int h0 = 0x6a09e667;
  int h1 = 0xbb67ae85;
  int h2 = 0x3c6ef372;
  int h3 = 0xa54ff53a;
  int h4 = 0x510e527f;
  int h5 = 0x9b05688c;
  int h6 = 0x1f83d9ab;
  int h7 = 0x5be0cd19;

  final List<int> w = List<int>.filled(64, 0);
  for (int chunk = 0; chunk < data.length; chunk += 64) {
    for (int i = 0; i < 16; i++) {
      final int j = chunk + i * 4;
      w[i] = ((data[j] << 24) |
              (data[j + 1] << 16) |
              (data[j + 2] << 8) |
              data[j + 3]) &
          0xffffffff;
    }
    for (int i = 16; i < 64; i++) {
      final int s0 =
          rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      final int s1 =
          rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & 0xffffffff;
    }

    int a = h0;
    int b = h1;
    int c = h2;
    int d = h3;
    int e = h4;
    int f = h5;
    int g = h6;
    int h = h7;

    for (int i = 0; i < 64; i++) {
      final int s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      final int ch = (e & f) ^ ((~e & 0xffffffff) & g);
      final int temp1 = (h + s1 + ch + k[i] + w[i]) & 0xffffffff;
      final int s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      final int maj = (a & b) ^ (a & c) ^ (b & c);
      final int temp2 = (s0 + maj) & 0xffffffff;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & 0xffffffff;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & 0xffffffff;
    }

    h0 = (h0 + a) & 0xffffffff;
    h1 = (h1 + b) & 0xffffffff;
    h2 = (h2 + c) & 0xffffffff;
    h3 = (h3 + d) & 0xffffffff;
    h4 = (h4 + e) & 0xffffffff;
    h5 = (h5 + f) & 0xffffffff;
    h6 = (h6 + g) & 0xffffffff;
    h7 = (h7 + h) & 0xffffffff;
  }

  final StringBuffer out = StringBuffer();
  for (final int v in <int>[h0, h1, h2, h3, h4, h5, h6, h7]) {
    out.write(v.toRadixString(16).padLeft(8, '0'));
  }
  return out.toString();
}