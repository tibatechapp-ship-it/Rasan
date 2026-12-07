"""mcp_session — جلسات خوادم MCP حقيقية (امتداد البند 1 من الموجة
الرابعة — نمط Anthropic MCP).

العقد المقفل:
- **تراسل JSON-RPC 2.0 حقيقي**: كل طلب له معرف متزايد وjsonrpc="2.0"،
  وكل رد إما result أو error{code,message} — رسائل مشوهة تُرفض
  (-32600) والطرق المجهولة تُعلن (-32601).
- **مصافحة initialize إلزامية**: طرق الأدوات قبل المصافحة تُرفض معلناً،
  وعدم تطابق إصدار البروتوكول يُعلن بالنسخة المدعومة — لا صمت.
- **أخطاء الأدوات ليست أخطاء بروتوكول**: فشل الأداة يعيد نتيجة
  isError=true بمحتوى نصي (عرف MCP)، وفشل البروتوكول يعيد JSON-RPC
  error — الفصل بينهما معلن.
- **دورة حياة معلنة**: new → initialized → closed — أي طلب بعد
  الإغلاق يُرفض بمعلن، والإغلاق لا يمرر صمتاً.
- **النقل داخل العميلة حتمي**: InMemoryLink يمرر الطلبات للخادم مباشرة
  — بلا شبكة ولا عشوائية، وجاهز للاستبدال بنقل stdio حقيقي.
"""
from __future__ import annotations

from typing import Any, Callable, Dict, List, Optional

MCP_PROTOCOL_VERSION = "2024-11-05"
JSONRPC = "2.0"

_ERR_PARSE = -32700
_ERR_INVALID_REQUEST = -32600
_ERR_METHOD_NOT_FOUND = -32601
_ERR_INVALID_PARAMS = -32602
_ERR_SESSION = -32002


class McpSessionError(Exception):
    """خطأ جلسة معلن: إغلاق أو بروتوكول أو معاملات."""


class InMemoryLink:
    """نقل حتمي داخل العميلة: client.request(req) → response dict."""

    def __init__(self, server: "McpServerSession") -> None:
        self.server = server
        self.closed = False

    def request(self, req: Dict[str, Any]) -> Dict[str, Any]:
        if self.closed or self.server.state == "closed":
            raise McpSessionError(
                "قناة النقل مغلقة — أنشئ جلسة جديدة لإعادة الاتصال")
        return self.server.handle_request(req)

    def close(self) -> None:
        self.closed = True


class McpServerSession:
    """خادم MCP مصغر: initialize + tools/list + tools/call."""

    def __init__(self, tools: List[Dict[str, Any]],
                 call_fn: Callable[[str, Dict[str, Any]], Any],
                 server_name: str = "rasan-mcp-server",
                 protocol_version: str = MCP_PROTOCOL_VERSION) -> None:
        self.tools = {t["name"]: t for t in tools}
        self.call_fn = call_fn
        self.server_name = server_name
        self.protocol_version = protocol_version
        self.state = "new"

    # ------------------------------------------------------ البروتوكول
    def _error(self, req_id: Any, code: int, message: str) -> Dict[str, Any]:
        return {"jsonrpc": JSONRPC, "id": req_id,
                "error": {"code": code, "message": message}}

    def handle_request(self, req: Any) -> Dict[str, Any]:
        """معالجة طلب JSON-RPC 2.0 واحد — رد result أو error دائماً."""
        if not isinstance(req, dict) or req.get("jsonrpc") != JSONRPC \
                or not isinstance(req.get("method"), str):
            return self._error(None, _ERR_INVALID_REQUEST,
                               "طلب ليس JSON-RPC 2.0 سليماً — المطلوب: "
                               "jsonrpc='2.0' وmethod نصي")
        req_id = req.get("id")
        method = req["method"]
        if self.state == "closed":
            return self._error(req_id, _ERR_SESSION,
                               "الجلسة مغلقة — لا طلبات بعد الإغلاق؛ "
                               "أنشئ جلسة جديدة لإعادة الاتصال")
        params = req.get("params") or {}
        if method == "initialize":
            return self._initialize(req_id, params)
        if self.state != "initialized":
            return self._error(
                req_id, _ERR_SESSION,
                f"الجلسة غير مُصافحة — أرسل initialize أولاً (الحالة: "
                f"{self.state})")
        if method == "tools/list":
            return {"jsonrpc": JSONRPC, "id": req_id,
                    "result": {"tools": list(self.tools.values())}}
        if method == "tools/call":
            return self._tools_call(req_id, params)
        return self._error(req_id, _ERR_METHOD_NOT_FOUND,
                           f"طريقة غير معروفة: '{method}' — المدعومة: "
                           f"initialize/tools/list/tools/call")

    def _initialize(self, req_id: Any, params: Any) -> Dict[str, Any]:
        if not isinstance(params, dict):
            return self._error(req_id, _ERR_INVALID_PARAMS,
                               "معاملات initialize مفقودة")
        asked = params.get("protocolVersion")
        if asked != self.protocol_version:
            return self._error(
                req_id, _ERR_INVALID_PARAMS,
                f"إصدار بروتوكول غير مدعوم: {asked!r} — يدعم هذا "
                f"الخادم: '{self.protocol_version}'")
        self.state = "initialized"
        return {"jsonrpc": JSONRPC, "id": req_id,
                "result": {"protocolVersion": self.protocol_version,
                           "capabilities": {"tools": {}},
                           "serverInfo": {"name": self.server_name,
                                          "version": "1.0"}}}

    def _tools_call(self, req_id: Any, params: Any) -> Dict[str, Any]:
        if not isinstance(params, dict) \
                or not isinstance(params.get("name"), str):
            return self._error(req_id, _ERR_INVALID_PARAMS,
                               "tools/call يتطلب params{name, arguments}")
        name = params["name"]
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            return self._error(req_id, _ERR_INVALID_PARAMS,
                               "arguments يجب أن يكون كائناً")
        if name not in self.tools:
            return self._error(
                req_id, _ERR_INVALID_PARAMS,
                f"أداة غير معروفة: '{name}' — أدوات الخادم: "
                f"{sorted(self.tools)}")
        try:
            out = self.call_fn(name, args)
        except Exception as exc:   # خطأ أداة = نتيجة isError (عرف MCP)
            return {"jsonrpc": JSONRPC, "id": req_id,
                    "result": {"content": [{"type": "text",
                                            "text": f"فشل الأداة: {exc}"}],
                               "isError": True}}
        return {"jsonrpc": JSONRPC, "id": req_id,
                "result": {"content": [{"type": "text",
                                        "text": str(out)}],
                           "isError": False}}

    def close(self) -> None:
        self.state = "closed"


class McpClientSession:
    """عميل MCP مصغر: مصافحة ثم قائمة أدوات ثم استدعاء — بدورة حياة."""

    def __init__(self, link: InMemoryLink,
                 client_info: Optional[Dict[str, str]] = None) -> None:
        self.link = link
        self.client_info = client_info or {"name": "rasan-agentx",
                                           "version": "1.0"}
        self._next_id = 0
        self.state = "new"
        self.server_info: Optional[Dict[str, Any]] = None

    # ------------------------------------------------------ البروتوكول
    def _request(self, method: str, params: Optional[Dict] = None) -> Dict:
        self._next_id += 1
        req = {"jsonrpc": JSONRPC, "id": self._next_id, "method": method}
        if params is not None:
            req["params"] = params
        resp = self.link.request(req)
        if resp.get("id") != self._next_id:
            raise McpSessionError(
                f"رد بمعرف لا يطابق الطلب ({resp.get('id')} != "
                f"{self._next_id}) — النقل معطوب")
        if "error" in resp:
            err = resp["error"]
            raise McpSessionError(
                f"خطأ بروتوكول {err.get('code')}: {err.get('message')}")
        return resp.get("result") or {}

    def initialize(self) -> Dict[str, Any]:
        """المصافحة: تفاوض الإصدار — عدم التطابق يُعلن ولا تُفتح جلسة."""
        result = self._request("initialize", {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {"tools": {}},
            "clientInfo": self.client_info})
        self.server_info = result.get("serverInfo")
        self.state = "initialized"
        return result

    def list_tools(self) -> List[Dict[str, Any]]:
        if self.state != "initialized":
            raise McpSessionError(
                "قائمة الأدوات تتطلب مصافحة initialize أولاً")
        return self._request("tools/list").get("tools") or []

    def call_tool(self, name: str, arguments: Dict[str, Any]) -> Dict:
        """استدعاء أداة: يعيد {content, isError} — isError=true يعني
        فشل أداة معلن (ليس فشل بروتوكول)."""
        if self.state != "initialized":
            raise McpSessionError(
                "استدعاء الأدوات يتطلب مصافحة initialize أولاً")
        result = self._request("tools/call",
                               {"name": name, "arguments": arguments})
        return {"content": result.get("content") or [],
                "isError": bool(result.get("isError"))}

    @property
    def closed(self) -> bool:
        return self.link.closed or (self.link.server.state == "closed")

    def close(self) -> None:
        self.link.close()
        self.link.server.close()
        self.state = "closed"
