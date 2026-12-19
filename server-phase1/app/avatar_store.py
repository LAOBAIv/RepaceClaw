"""账号头像上传校验、随机落盘与同源访问。

安全约束：
- 仅接受 JPEG / PNG / WebP，按文件头（magic + 尺寸解析）识别真实类型，不信任原始文件名和
  客户端 Content-Type；
- 最大 2MB、宽高最大 4096、总像素最大 4096×4096；
- 存储文件名使用 32 位随机十六进制 + 服务端识别出的扩展名；
- 访问只在固定头像目录内按严格文件名正则解析，拒绝路径穿越。
"""
from __future__ import annotations

import os
import re
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from . import config

AVATAR_URL_PREFIX = "/api/v1/auth/avatars/"
AVATAR_FILENAME_RE = re.compile(r"^[a-f0-9]{32}\.(?:jpg|png|webp)$")


class AvatarError(Exception):
    def __init__(self, status_code: int, code: str, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


@dataclass(frozen=True)
class AvatarImage:
    mime: str
    ext: str
    width: int
    height: int


def avatar_dir() -> Path:
    return Path(config.AVATAR_DIR)


def ensure_avatar_dir() -> Path:
    directory = avatar_dir()
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=0o755)
        os.chmod(directory, 0o755)
    except OSError as exc:
        raise AvatarError(500, "avatar_storage_error", "头像目录不可用，请稍后重试") from exc
    return directory


def _invalid(message: str = "图片文件损坏或格式不完整") -> AvatarError:
    return AvatarError(400, "avatar_invalid_image", message)


def _jpeg_dimensions(data: bytes) -> tuple[int, int]:
    n = len(data)
    if n < 4 or not data.startswith(b"\xff\xd8\xff"):
        raise _invalid("JPEG 文件头不完整")
    i = 2
    width = height = 0
    while i < n:
        if data[i] != 0xFF:
            i += 1
            continue
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = data[i]
        i += 1
        if marker == 0xD9:  # EOI
            break
        if marker == 0xDA:  # SOS，后续为压缩数据，SOF 应在此之前出现
            break
        if marker == 0x01 or 0xD0 <= marker <= 0xD7:
            continue
        if i + 2 > n:
            raise _invalid("JPEG 段长度缺失")
        seg_len = int.from_bytes(data[i:i + 2], "big")
        if seg_len < 2 or i + seg_len > n:
            raise _invalid("JPEG 段数据不完整")
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            if seg_len < 7 or i + 7 > n:
                raise _invalid("JPEG 尺寸信息不完整")
            height = int.from_bytes(data[i + 3:i + 5], "big")
            width = int.from_bytes(data[i + 5:i + 7], "big")
            break
        i += seg_len
    if width <= 0 or height <= 0:
        raise _invalid("无法解析 JPEG 尺寸")
    if not data.endswith(b"\xff\xd9"):
        raise _invalid("JPEG 文件尾部不完整")
    return width, height


def _png_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) < 45 or not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise _invalid("PNG 文件头不完整")
    if data[12:16] != b"IHDR" or int.from_bytes(data[8:12], "big") != 13:
        raise _invalid("PNG IHDR 块缺失")
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    if width <= 0 or height <= 0:
        raise _invalid("无法解析 PNG 尺寸")
    if b"IEND" not in data[-32:]:
        raise _invalid("PNG 文件尾部不完整")
    return width, height


def _webp_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) < 30 or data[0:4] != b"RIFF" or data[8:12] != b"WEBP":
        raise _invalid("WebP 文件头不完整")
    riff_size = int.from_bytes(data[4:8], "little") + 8
    if riff_size > len(data):
        raise _invalid("WebP 文件长度与头信息不一致")
    chunk = data[12:16]
    if chunk == b"VP8 ":
        if len(data) < 30 or data[23:26] != b"\x9d\x01\x2a":
            raise _invalid("WebP VP8 帧头不完整")
        width = int.from_bytes(data[26:28], "little") & 0x3FFF
        height = int.from_bytes(data[28:30], "little") & 0x3FFF
    elif chunk == b"VP8L":
        if len(data) < 25 or data[20] != 0x2F:
            raise _invalid("WebP VP8L 头不完整")
        bits = int.from_bytes(data[21:25], "little")
        width = (bits & 0x3FFF) + 1
        height = ((bits >> 14) & 0x3FFF) + 1
    elif chunk == b"VP8X":
        if len(data) < 30:
            raise _invalid("WebP VP8X 头不完整")
        width = int.from_bytes(data[24:27], "little") + 1
        height = int.from_bytes(data[27:30], "little") + 1
    else:
        raise _invalid("不支持的 WebP 编码块")
    return width, height


def detect_avatar(data: bytes) -> AvatarImage:
    """按文件头识别格式与宽高，并执行 2MB/尺寸限制。"""
    if not data:
        raise AvatarError(400, "avatar_empty", "头像文件为空")
    if len(data) > config.AVATAR_MAX_BYTES:
        raise AvatarError(413, "avatar_too_large", "头像大小不能超过 2MB")
    if data.startswith(b"\xff\xd8\xff"):
        mime, ext = "image/jpeg", "jpg"
        width, height = _jpeg_dimensions(data)
    elif data.startswith(b"\x89PNG\r\n\x1a\n"):
        mime, ext = "image/png", "png"
        width, height = _png_dimensions(data)
    elif len(data) >= 12 and data[0:4] == b"RIFF" and data[8:12] == b"WEBP":
        mime, ext = "image/webp", "webp"
        width, height = _webp_dimensions(data)
    else:
        raise AvatarError(415, "avatar_unsupported_type", "仅支持 JPEG、PNG、WebP 格式的头像")
    if width <= 0 or height <= 0:
        raise _invalid("无法解析图片尺寸")
    max_dim = config.AVATAR_MAX_DIMENSION
    max_pixels = config.AVATAR_MAX_PIXELS
    if width > max_dim or height > max_dim or width * height > max_pixels:
        raise AvatarError(
            400, "avatar_dimensions_too_large",
            f"头像尺寸不能超过 {max_dim}×{max_dim} 像素（总像素不超过 {max_pixels}）",
        )
    return AvatarImage(mime=mime, ext=ext, width=width, height=height)


def save_avatar(data: bytes, image: AvatarImage) -> str:
    """原子写入随机文件名的头像文件，返回安全文件名。"""
    directory = ensure_avatar_dir()
    for _ in range(5):
        filename = f"{secrets.token_hex(16)}.{image.ext}"
        path = directory / filename
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        except FileExistsError:
            continue
        except OSError as exc:
            raise AvatarError(500, "avatar_storage_error", "头像保存失败，请稍后重试") from exc
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            try:
                os.chmod(path, 0o644)
            except OSError:
                pass
            return filename
        except OSError as exc:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            raise AvatarError(500, "avatar_storage_error", "头像保存失败，请稍后重试") from exc
    raise AvatarError(500, "avatar_storage_error", "头像保存失败，请稍后重试")


def avatar_url_for(filename: str) -> str:
    return f"{AVATAR_URL_PREFIX}{filename}"


def resolve_avatar_file(filename: str) -> Optional[Path]:
    """严格校验文件名并限制在头像目录内，防止路径穿越。"""
    if not filename or not AVATAR_FILENAME_RE.fullmatch(filename):
        return None
    try:
        directory = avatar_dir().resolve()
        path = (directory / filename).resolve()
    except OSError:
        return None
    if path.parent != directory:
        return None
    return path


def delete_avatar_by_url(avatar_url: Optional[str]) -> None:
    """仅删除本服务生成的头像文件；外部 URL/非法路径一律忽略。"""
    if not avatar_url or not avatar_url.startswith(AVATAR_URL_PREFIX):
        return
    filename = avatar_url[len(AVATAR_URL_PREFIX):].split("?", 1)[0]
    path = resolve_avatar_file(filename)
    if path is None:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass