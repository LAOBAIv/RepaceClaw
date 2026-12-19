"""远程 MCP（Model Context Protocol）客户端：Streamable HTTP / SSE transport。

面向 RepaceClaw 的「连接器/MCP 工具」能力：连接一个远程 MCP server，
完成 initialize → tools/list → tools/call，并把工具结果转成编排层可用的 dict。

协议参考：Model Context Protocol（2024-11-05 起推荐 Streamable HTTP）。
兼容两种响应形态：
- 普通 JSON：单条 JSON-RPC 响应；
- SSE 流：`Content-Type: text/event-stream`，多个 `data:` 行各为一条 JSON-RPC 消息。
"""
import asyncio
import json
from typing import Any, Optional

import httpx

# 连接/调用超时（秒）。远程 MCP 可能较慢，给足余量但避免无限挂起。
CONNECT_TIMEOUT = 20.0
CALL_TIMEOUT = 60.0

PROTOCOL_VERSION = "2024-11-05"


class MCPError(Exception):
    """MCP 协议层或传输层错误，统一抛出给上层，附带可读信息。"""


def _extract_json_lines(text: str) -> list[dict]:
    """从普通 JSON 或 SSE 文本中抽取 JSON-RPC 消息。

    普通响应可能是单个 JSON 对象；SSE 响应是若干 `data:` 行。
    这里逐行扫描，凡是能被 JSON 解析的 object 都收进来，SSE 的 `event:`/`id:` 行忽略。
    """
    out: list[dict] = []
    if not text:
        return out
    stripped = text.strip()
    # 先尝试整体解析（普通 JSON 单响应）
    if stripped.startswith("{"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                return [obj]
        except json.JSONDecodeError:
            pass
    # 逐行抽取 data: 内容
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("data:"):
            payload = line[5:].strip()
            if not payload:
                continue
            try:
                obj = json.loads(payload)
                if isinstance(obj, dict):
                    out.append(obj)
            except json.JSONDecodeError:
                continue
    return out


class MCPClient:
    """单一远程 MCP server 的异步客户端（每个连接器一个实例）。"""

    def __init__(self, url: str, headers: Optional[dict] = None,
                 timeout: float = CONNECT_TIMEOUT) -> None:
        url = (url or "").strip()
        if not url.startswith(("http://", "https://")):
            raise MCPError("MCP 地址必须是 http:// 或 https:// 开头的 URL")
        self.url = url
        self.headers = dict(headers or {})
        self.timeout = timeout
        self.session_id: Optional[str] = None
        self.server_info: dict = {}
        self._tools: list[dict] = []
        self._next_id = 0

    def _headers(self, sse_accept: bool = True) -> dict:
        h = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        h.update(self.headers)
        if self.session_id:
            h["Mcp-Session-Id"] = self.session_id
        return h

    async def _post(self, payload: dict, timeout: float) -> tuple[int, str, dict]:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.post(self.url, json=payload, headers=self._headers())
            sid = resp.headers.get("Mcp-Session-Id") or resp.headers.get("mcp-session-id")
            if sid:
                self.session_id = sid
            return resp.status_code, resp.text, {}

    async def _rpc(self, method: str, params: Optional[dict] = None,
                   timeout: float = CALL_TIMEOUT) -> dict:
        self._next_id += 1
        request_id = self._next_id
        payload = {"jsonrpc": "2.0", "id": request_id, "method": method}
        if params is not None:
            payload["params"] = params

        try:
            status, text, _ = await self._post(payload, timeout)
        except httpx.TimeoutException as exc:
            raise MCPError(f"MCP 请求超时（{method}）：{exc}") from exc
        except httpx.HTTPError as exc:
            raise MCPError(f"MCP 连接失败（{method}）：{exc}") from exc

        if status not in (200, 202):
            raise MCPError(f"MCP 服务返回 HTTP {status}：{text[:300]}")

        messages = _extract_json_lines(text)
        if not messages:
            raise MCPError(f"MCP 响应为空或无法解析：{text[:300]}")

        # 找到匹配 id 的响应；SSE 流里可能夹带通知/进度，跳过
        for msg in messages:
            if msg.get("id") == request_id or msg.get("id") == str(request_id):
                if msg.get("error"):
                    raise MCPError(f"MCP 调用 {method} 返回错误：{json.dumps(msg['error'], ensure_ascii=False)}")
                return msg.get("result") or {}

        # 没找到对应 id：取最后一条带 result 的消息兜底
        for msg in reversed(messages):
            if "result" in msg:
                return msg["result"]
        raise MCPError(f"MCP 响应缺少结果（{method}）")

    async def initialize(self) -> dict:
        result = await self._rpc("initialize", {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "repaceclaw", "version": "1.0"},
        }, timeout=CONNECT_TIMEOUT)
        self.server_info = result.get("serverInfo") or {}
        # 通知服务端初始化完成（可失败忽略，部分实现不强要求）
        try:
            self._next_id += 1
            note_id = self._next_id
            await self._post({
                "jsonrpc": "2.0",
                "method": "notifications/initialized",
                "params": {},
            }, CONNECT_TIMEOUT)
        except Exception:
            pass
        return result

    async def list_tools(self) -> list[dict]:
        result = await self._rpc("tools/list", {}, timeout=CONNECT_TIMEOUT)
        tools = result.get("tools") or []
        self._tools = [t for t in tools if isinstance(t, dict)]
        return self._tools

    async def call_tool(self, name: str, arguments: Optional[dict] = None) -> dict:
        result = await self._rpc("tools/call", {
            "name": name,
            "arguments": arguments or {},
        })
        return self._normalize_tool_result(result)

    @staticmethod
    def _normalize_tool_result(result: dict) -> dict:
        """把 MCP 工具结果转成编排层统一格式。

        返回 {"status": "ok"|"error", "data": {...}}；
        data.text 为提取出的纯文本，data.raw 为原始 content 数组。
        """
        content = result.get("content") or []
        is_error = bool(result.get("isError"))
        texts: list[str] = []
        structured: list[dict] = []
        for item in content:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "text":
                texts.append(str(item.get("text") or ""))
            elif item.get("type") == "image":
                texts.append(f"[image: {item.get('mimeType', 'image')}]")
            else:
                structured.append(item)
        text = "\n".join(texts).strip()
        data: dict = {"text": text}
        if structured:
            data["structured"] = structured
        if result.get("structuredContent"):
            data["structuredContent"] = result["structuredContent"]
        status = "error" if is_error else "ok"
        return {"status": status, "data": data, "raw": result}


async def fetch_mcp_tools(url: str, headers: Optional[dict] = None) -> tuple[dict, list[dict]]:
    """测试连接并拉取工具清单。返回 (server_info, tools)。失败抛 MCPError。"""
    client = MCPClient(url, headers)
    info = await client.initialize()
    tools = await client.list_tools()
    return info, tools


async def call_mcp_tool(url: str, name: str, arguments: Optional[dict],
                        headers: Optional[dict] = None) -> dict:
    """连接并调用单个 MCP 工具。"""
    client = MCPClient(url, headers)
    await client.initialize()
    return await client.call_tool(name, arguments)
