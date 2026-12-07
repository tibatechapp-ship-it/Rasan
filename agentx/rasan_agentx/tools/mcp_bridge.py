"""mcp_bridge — جسر MCP (البند 1 من خريطة الإثراء — نمط Anthropic MCP).

المعنى: سجل أدواتنا يستوعب كتالوجات الأدوات الخارجية المكتوبة بمواصفة
MCP (inputSchema بصيغة JSON Schema) — بلا تبعيات تشغيلية جديدة وبنفس
عقودنا المقفلة:
- **الترجمة المعلنة**: JSON Schema → ParamSpec (string→str، integer→int،
  number→float، boolean→bool، array→list، object→dict؛ minimum/maximum/
  maxLength تُترجم لحدودنا) — فالأداة الخارجية ترث تحقق مخططنا ورسائل
  الخطأ التي تصلح المسار وسجل التدقيق كاملاً.
- **بلا اتصال = إعلان لا اختراع**: أداة مستوردة بلا adapter يُستدعى
  برسالة تصلح المسار (كيف تصِل الخادم + مدخلاتك) — لا نتيجة مصطنعة.
- **بواسطة adapter**: يمرر المدخلات المتحقق منها إلى الدالة المقدمة —
  حتمية وقابلة للاختبار بلا شبكة.
- **البادئة والتصادم**: كل أداة مستوردة تُسبق بـ prefix افتراضياً،
  والاسم المتصادم يُرفض.
"""
from __future__ import annotations

import json
import re
from typing import Any, Callable, Dict, List, Optional

from rasan_agentx.tools.registry import ParamSpec, ToolRegistry, ToolSpec

MANIFEST_SCHEMA = "rasan-mcp-manifest/1"

_TYPE_MAP = {"string": "str", "integer": "int", "number": "float",
             "boolean": "bool", "array": "list", "object": "dict"}


class McpBridge:
    """مستوعب كتالوجات أدوات MCP داخل سجل ACI المحلي."""

    def __init__(self, registry: ToolRegistry, server: str = "mcp-server",
                 adapter: Optional[Callable[..., Any]] = None,
                 prefix: str = "mcp_") -> None:
        self._registry = registry
        self._server = server
        self._adapter = adapter
        self._prefix = prefix
        self._session: Optional[Any] = None

    # ------------------------------------------------------ الاستيعاب
    def load_manifest(self, manifest: Dict[str, Any]) -> List[str]:
        """استيراد كتالوج: يعيد قائمة الأسماء المسجلة في السجل المحلي."""
        if not isinstance(manifest, dict) \
                or manifest.get("schema") != MANIFEST_SCHEMA:
            raise ValueError(
                f"كتالوج MCP بمخطط غير معروف — المطلوب: "
                f"'{MANIFEST_SCHEMA}' مع 'server' و'tools'")
        server = manifest.get("server") or self._server
        tools = manifest.get("tools")
        if not isinstance(tools, list) or not tools:
            raise ValueError(
                "قائمة الأدوات مفقودة أو فارغة — المطلوب: tools=[...] "
                "كل عنصر فيه name وdescription وinputSchema")
        imported: List[str] = []
        for i, tool in enumerate(tools):
            imported.append(self._import_one(i, tool, server))
        return imported

    def load_manifest_file(self, path: str) -> List[str]:
        try:
            manifest = json.loads(open(path, encoding="utf-8").read())
        except FileNotFoundError:
            raise ValueError(f"ملف الكتالوج غير موجود: {path} — "
                             f"مرّر مساراً صحيحاً لملف JSON")
        except json.JSONDecodeError as exc:
            raise ValueError(f"ملف الكتالوج ليس JSON سليماً ({path}): "
                             f"{exc}")
        return self.load_manifest(manifest)

    def _import_one(self, i: int, tool: Any, server: str,
                    fn: Optional[Callable[..., Any]] = None) -> str:
        if not isinstance(tool, dict):
            raise ValueError(f"الأداة رقم {i}: عنصر غير مهيكل — المطلوب "
                             f"كائن فيه name وinputSchema")
        name = tool.get("name")
        if not isinstance(name, str) \
                or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
            raise ValueError(
                f"الأداة رقم {i}: الاسم مفقود أو غير صالح ({name!r}) — "
                f"المقبول: أحرف لاتينية/شرطة سفلية تبدأ بحرف")
        params = self._params_from_schema(name, tool.get("inputSchema"))
        full_name = self._prefix + name
        if self._registry.get(full_name) is not None:
            raise ValueError(
                f"الأداة '{full_name}' مسجلة مسبقاً في السجل — غيّر "
                f"البادئة ({self._prefix}) أو اسم الأداة في الكتالوج")
        desc = str(tool.get("description", ""))[:160]
        self._registry.register(ToolSpec(
            full_name, f"[MCP:{server}] {desc}", params,
            fn if fn is not None else self._make_fn(name, server)))
        return full_name

    def _params_from_schema(self, name: str,
                            schema: Any) -> List[ParamSpec]:
        if not isinstance(schema, dict) or schema.get("type") != "object":
            raise ValueError(
                f"الأداة '{name}': inputSchema مفقود أو ليس كائناً "
                f"(type=object) — مواصفة MCP تفرض JSON Schema كائنياً")
        required = set(schema.get("required", []))
        specs: List[ParamSpec] = []
        for pname, p in (schema.get("properties") or {}).items():
            mapped = _TYPE_MAP.get(p.get("type"))
            if mapped is None:
                raise ValueError(
                    f"الأداة '{name}' معامل '{pname}': نوع JSON غير "
                    f"مدعوم '{p.get('type')}' — المدعوم: "
                    f"{sorted(_TYPE_MAP)}")
            specs.append(ParamSpec(
                pname, mapped, required=pname in required,
                min_value=p.get("minimum"), max_value=p.get("maximum"),
                max_len=p.get("maxLength"),
                description=str(p.get("description", ""))[:120]))
        return specs

    # ------------------------------------------------------ التنفيذ
    def _make_fn(self, name: str, server: str) -> Callable[..., Any]:
        adapter = self._adapter

        def _call(**kwargs: Any) -> Dict[str, Any]:
            if adapter is None:
                raise ValueError(
                    f"أداة MCP '{name}' غير متصلة بخادم فعلي — مرّر "
                    f"adapter عند إنشاء McpBridge أو وصّل خادم "
                    f"'{server}'؛ مدخلاتك المتحقق منها: "
                    f"{json.dumps(kwargs, ensure_ascii=False)[:200]}")
            return {"server": server, "tool": name, "result": adapter(**kwargs)}

        return _call

    # ----------------------------------- جلسة خادم حقيقية (الموجة 4)
    def load_session(self, session: Any) -> List[str]:
        """اتصال بجلسة خادم MCP حية: مصافحة + tools/list + استيراد كل
        أداة بترجمة JSON Schema نفسها — الاستدعاء يمر عبر الجلسة."""
        from rasan_agentx.tools.mcp_session import McpSessionError
        if self._session is not None and not self._session.closed:
            raise ValueError(
                f"الجسر متصل أصلاً بجلسة خادم '{self._server}' — افصل "
                f"أولاً عبر disconnect() قبل اتصال جديد")
        session.initialize()
        tools = session.list_tools()
        imported: List[str] = []
        for i, tool in enumerate(tools):
            tool = dict(tool)
            tool.setdefault("description", "")
            imported.append(self._import_one(
                i, tool, self._server,
                fn=self._make_session_fn(session, tool["name"])))
        self._session = session
        return imported

    def disconnect(self) -> None:
        """فصل الجلسة: الأدوات المستوردة تبقى مسجلة وأي استدعاء بعدها
        يُعلن انقطاع الاتصال — لا نتيجة مصطنعة."""
        if self._session is not None and not self._session.closed:
            self._session.close()
        self._session = None

    @property
    def connected(self) -> bool:
        return self._session is not None and not self._session.closed

    def _make_session_fn(self, session: Any, name: str) -> Callable[..., Any]:
        def _call(**kwargs: Any) -> Dict[str, Any]:
            if session.closed:
                raise ValueError(
                    f"جلسة خادم MCP مغلقة — الأداة '{name}' غير متاحة "
                    f"حالياً؛ أعد الاتصال عبر load_session بجلسة جديدة")
            out = session.call_tool(name, kwargs)
            if out["isError"]:
                text = "".join(c.get("text", "") for c in out["content"])
                raise ValueError(
                    f"خادم MCP رفض تنفيذ '{name}': {text[:200]}")
            text = "".join(c.get("text", "") for c in out["content"])
            return {"server": self._server, "tool": name,
                    "result": text}
        return _call
