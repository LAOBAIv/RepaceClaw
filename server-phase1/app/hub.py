"""连接中心：设备长连接、在线状态、工具调用等待、任务事件订阅、产物流式透传。

单机内存实现，多实例部署时替换为 Redis + 消息总线。
产物透传：服务端不落盘，通过设备 outbound WebSocket 拉取分片，按消费端 ack 限流；
单请求队列上限受 config.ARTIFACT_MAX_BUFFER_BYTES（默认 4MB）约束；空闲 60 秒断开。
"""
import asyncio
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional

from fastapi import WebSocket

from . import config, db


class ArtifactStreamError(Exception):
    def __init__(self, status_code: int, code: str, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


@dataclass
class ArtifactStream:
    stream_id: str
    device_id: str
    data_id: str
    version: int
    offset: int
    length: int
    chunk_size: int
    queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    next_seq: int = 1
    received: int = 0
    queued_bytes: int = 0
    eof_seen: bool = False
    closed: bool = False
    error: Optional[tuple[str, str]] = None


class Hub:
    def __init__(self) -> None:
        self._ws: dict[str, WebSocket] = {}
        self._last_seen: dict[str, float] = {}
        self._send_locks: dict[str, asyncio.Lock] = {}
        # msg_id -> (下发目标 device_id, Future)；结果只认目标设备连接的回报
        self._pending: dict[str, tuple[str, asyncio.Future]] = {}
        self._subscribers: dict[str, set[asyncio.Queue]] = {}
        # 产物流式透传：stream_id -> ArtifactStream；设备 -> 并发计数
        self._artifact_streams: dict[str, ArtifactStream] = {}
        self._artifact_device_counts: dict[str, int] = {}

    # ---------- 设备连接 ----------

    async def connect(self, device_id: str, ws: WebSocket) -> None:
        old = self._ws.get(device_id)
        if old is not None and old is not ws:
            try:
                await old.close(code=4000, reason="同一设备在其他位置登录")
            except Exception:
                pass
        self._ws[device_id] = ws
        self._last_seen[device_id] = time.time()

    def disconnect(self, device_id: str, ws: WebSocket) -> None:
        if self._ws.get(device_id) is ws:
            self._ws.pop(device_id, None)
            self._send_locks.pop(device_id, None)
            self._fail_device_streams(device_id, "device_disconnected", "设备连接已断开")

    def is_online(self, device_id: str) -> bool:
        if device_id not in self._ws:
            return False
        ts = self._last_seen.get(device_id, 0)
        return (time.time() - ts) <= config.DEVICE_TIMEOUT

    def touch(self, device_id: str) -> None:
        self._last_seen[device_id] = time.time()

    def online_ids(self) -> list[str]:
        return [d for d in list(self._ws.keys()) if self.is_online(d)]

    def status_of(self, device_id: str) -> str:
        return "online" if self.is_online(device_id) else "offline"

    async def send_json(self, device_id: str, payload: dict) -> None:
        ws = self._ws.get(device_id)
        if ws is None:
            raise ConnectionError(f"设备 {device_id} 不在线")
        lock = self._send_locks.setdefault(device_id, asyncio.Lock())
        async with lock:
            await ws.send_json(payload)

    # ---------- 指令下发 ----------

    async def call_tool(self, device_id: str, tool: str, args: dict,
                        timeout: Optional[float] = None) -> dict:
        """向设备下发工具调用并等待结果。"""
        ws = self._ws.get(device_id)
        if ws is None or not self.is_online(device_id):
            raise ConnectionError(f"设备 {device_id} 不在线")

        msg_id = uuid.uuid4().hex[:16]
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._pending[msg_id] = (device_id, fut)
        try:
            await self.send_json(device_id, {
                "msg_id": msg_id,
                "type": "tool_call",
                "tool": tool,
                "args": args,
                "timeout_ms": int((timeout or config.TOOL_TIMEOUT_SECONDS) * 1000),
            })
            return await asyncio.wait_for(fut, timeout=timeout or config.TOOL_TIMEOUT_SECONDS)
        finally:
            self._pending.pop(msg_id, None)

    def resolve_tool_result(self, msg_id: str, result: dict, device_id: str) -> bool:
        """仅接受被下发目标设备（device_id）连接的返回；其它设备/伪造来源一律忽略。"""
        entry = self._pending.get(msg_id)
        if not entry:
            return False
        target_device, fut = entry
        if not device_id or target_device != device_id:
            return False
        if fut and not fut.done():
            fut.set_result(result)
            return True
        return False

    # ---------- 产物流式透传（不落盘） ----------

    def active_artifact_streams(self, device_id: Optional[str] = None) -> int:
        if device_id:
            return int(self._artifact_device_counts.get(device_id, 0))
        return len(self._artifact_streams)

    async def open_artifact_stream(self, device_id: str, data_id: str, version: int,
                                   offset: int, length: int) -> ArtifactStream:
        """向在线设备发起产物分片拉取；不落任何临时文件。"""
        if not self.is_online(device_id):
            raise ArtifactStreamError(409, "device_offline", f"设备 {device_id} 离线")
        if self.active_artifact_streams(device_id) >= config.ARTIFACT_MAX_CONCURRENCY:
            raise ArtifactStreamError(
                429, "device_stream_busy",
                f"设备并发透传已达上限 {config.ARTIFACT_MAX_CONCURRENCY}，请稍后重试",
            )
        stream_id = "as_" + uuid.uuid4().hex[:16]
        queue: asyncio.Queue = asyncio.Queue(maxsize=8)
        stream = ArtifactStream(
            stream_id=stream_id,
            device_id=device_id,
            data_id=data_id,
            version=int(version),
            offset=int(offset),
            length=int(length),
            chunk_size=config.ARTIFACT_CHUNK_SIZE,
            queue=queue,
        )
        self._artifact_streams[stream_id] = stream
        self._artifact_device_counts[device_id] = self._artifact_device_counts.get(device_id, 0) + 1
        try:
            await self.send_json(device_id, {
                "type": "artifact_stream_open",
                "stream_id": stream_id,
                "data_id": data_id,
                "version": int(version),
                "offset": int(offset),
                "length": int(length),
                "chunk_size": config.ARTIFACT_CHUNK_SIZE,
                "idle_timeout": config.ARTIFACT_IDLE_TIMEOUT,
            })
        except Exception as exc:
            await self.close_artifact_stream(stream_id, notify=False)
            raise ArtifactStreamError(409, "device_offline", f"设备发送失败：{type(exc).__name__}")
        return stream

    def _stream_of(self, device_id: str, stream_id: str) -> Optional[ArtifactStream]:
        stream = self._artifact_streams.get(stream_id)
        if not stream or stream.device_id != device_id or stream.closed:
            return None
        return stream

    def _put_stream_event(self, stream: ArtifactStream, item: tuple) -> bool:
        if stream.closed:
            return False
        if stream.queue.full():
            stream.error = ("slow_consumer", "消费端速度过慢，传输队列已满")
            return False
        try:
            stream.queue.put_nowait(item)
            return True
        except asyncio.QueueFull:
            stream.error = ("slow_consumer", "消费端速度过慢，传输队列已满")
            return False

    async def feed_artifact_chunk(self, device_id: str, stream_id: str, seq: int,
                                  data: bytes, eof: bool) -> bool:
        stream = self._stream_of(device_id, stream_id)
        if not stream:
            return False
        if seq != stream.next_seq:
            stream.error = ("stream_seq_mismatch", f"分片序号错误：期望 {stream.next_seq} 收到 {seq}")
            self._put_stream_event(stream, ("error", *stream.error))
            return False
        if stream.received + len(data) > stream.length:
            stream.error = ("stream_size_mismatch", "设备返回分片总长度超过请求范围")
            self._put_stream_event(stream, ("error", *stream.error))
            return False
        if stream.queued_bytes + len(data) > config.ARTIFACT_MAX_BUFFER_BYTES:
            stream.error = ("buffer_limit_exceeded", "单请求缓冲超过 4MB 上限")
            self._put_stream_event(stream, ("error", *stream.error))
            return False
        if not self._put_stream_event(stream, ("chunk", seq, bytes(data), bool(eof))):
            self._put_stream_event(stream, ("error", *(stream.error or ("slow_consumer", "队列已满"))))
            return False
        stream.next_seq += 1
        stream.received += len(data)
        stream.queued_bytes += len(data)
        if eof:
            stream.eof_seen = True
        return True

    async def feed_artifact_error(self, device_id: str, stream_id: str, code: str, message: str) -> bool:
        stream = self._stream_of(device_id, stream_id)
        if not stream:
            return False
        code = (code or "device_stream_error")[:64]
        message = (message or "设备读取产物失败")[:300]
        stream.error = (code, message)
        return self._put_stream_event(stream, ("error", code, message))

    async def next_artifact_event(self, stream: ArtifactStream, timeout: float) -> tuple:
        """等待设备下一事件；消费端每取走一个分片才释放队列缓冲。"""
        item = await asyncio.wait_for(stream.queue.get(), timeout=timeout)
        if item and item[0] == "chunk":
            stream.queued_bytes = max(0, stream.queued_bytes - len(item[2]))
        return item

    async def ack_artifact_chunk(self, stream: ArtifactStream, seq: int) -> None:
        """消费端已写出分片后回 ack；设备收到 ack 才发送下一分片（背压）。"""
        if stream.closed:
            return
        try:
            await self.send_json(stream.device_id, {
                "type": "artifact_stream_ack",
                "stream_id": stream.stream_id,
                "seq": int(seq),
            })
        except Exception:
            pass

    async def close_artifact_stream(self, stream_id: str, notify: bool = True) -> None:
        stream = self._artifact_streams.pop(stream_id, None)
        if not stream:
            return
        stream.closed = True
        count = self._artifact_device_counts.get(stream.device_id, 0)
        if count <= 1:
            self._artifact_device_counts.pop(stream.device_id, None)
        else:
            self._artifact_device_counts[stream.device_id] = count - 1
        if notify:
            try:
                await self.send_json(stream.device_id, {
                    "type": "artifact_stream_cancel",
                    "stream_id": stream_id,
                })
            except Exception:
                pass

    def _fail_device_streams(self, device_id: str, code: str, message: str) -> None:
        for stream_id, stream in list(self._artifact_streams.items()):
            if stream.device_id != device_id:
                continue
            stream.closed = True
            stream.error = (code, message)
            try:
                stream.queue.put_nowait(("error", code, message))
            except asyncio.QueueFull:
                pass
            self._artifact_streams.pop(stream_id, None)
        self._artifact_device_counts.pop(device_id, None)

    def cancel_device_streams(self, device_id: str) -> None:
        self._fail_device_streams(device_id, "device_disconnected", "设备连接已断开")

    # ---------- 任务事件订阅 ----------

    def subscribe(self, task_id: str) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=1000)
        self._subscribers.setdefault(task_id, set()).add(q)
        return q

    def unsubscribe(self, task_id: str, q: asyncio.Queue) -> None:
        subs = self._subscribers.get(task_id)
        if not subs:
            return
        subs.discard(q)
        if not subs:
            self._subscribers.pop(task_id, None)

    def publish(self, task_id: str, event: dict) -> None:
        for q in list(self._subscribers.get(task_id, ())):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass

    def emit(self, task_id: str, type_: str, payload: dict) -> dict:
        """落库 + 广播，保证断线重连可补齐。"""
        ev = db.add_event(task_id, type_, payload)
        self.publish(task_id, ev)
        return ev


hub = Hub()