"""sandbox — مفسّر الكود المحصّن (البند 7 من خريطة الإثراء العالمية).

النمط المنقول من smolagents (Hugging Face) وQwen-Agent (Alibaba) محلياً:
وكيل يعبّر عن حساباته بكود Python عام — لكن داخل حصن معلن العقود:
- **عزل كامل**: الكود يُنفذ في عملية فرعية بمستوى -I (بلا بيئة مستخدم ولا
  مسارات محقونة) وبمجلد مؤقت فارغ، وstdin مقفول.
- **حدود موارد معلنة**: وقت (سقف 10 ثوانٍ عبر alarm داخلي + timeout أبوي)،
  ذاكرة RLIMIT_AS، معالج RLIMIT_CPU، كتابة ملفات RLIMIT_FSIZE=0، وعدد
  الملفات المفتوحة — كلها معلنة في الناتج.
- **قائمة وحدات بيضاء**: ما خارجها يُرفض قبل التشغيل برسالة تصلح المسار —
  الشبكة (socket/urllib/http) والعشوائية (random) خارجها إجبارياً.
- **حاجب AST ثابت**: يمنع open/eval/exec/__import__/getattr والخصائص
  التي تبدأ بـ__ قبل أي تنفيذ، والحاجب نفسه يعاد بناؤه داخل العملية
  الفرعية (دفاع في العمق).
- **ملفا تعريف معلنان**: standard (الافتراضي — 256MB ذاكرة) وadversary
  للخصم المتعمد — ذاكرة 64MB، ملفات مفتوحة 32، بيئة فارغة، جلسة جديدة،
  وعزل حاوية bubblewrap (unshare-all) **عند توفره على الجهاز**؛ بلا
  bubblewrap يعلن الناتج أن العزل process-level فقط — لا وعود صامتة.
- **الناتج عبر print()**: لا ملفات ولا تأثيرات جانبية — ما لم يُطبع
  يُعلن «لا مخرجات» ولا يُخترع.
"""
from __future__ import annotations

import ast
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any, Dict, List

_ALLOWED_MODULES = frozenset([
    "array", "base64", "bisect", "calendar", "collections", "copy",
    "csv", "datetime", "decimal", "difflib", "fractions", "functools",
    "heapq", "itertools", "json", "math", "operator", "re",
    "statistics", "string", "struct", "textwrap", "unicodedata",
])
_FORBIDDEN_CALLS = frozenset([
    "open", "eval", "exec", "compile", "__import__", "input",
    "breakpoint", "vars", "globals", "locals", "getattr", "setattr",
    "delattr", "help", "exit", "quit"])
_MAX_CODE = 5000
_MAX_STDOUT = 4000
_MAX_STDERR = 2000
_MEMORY_MB = 256
_MAX_TIMEOUT_S = 10
_MARKER = "__RASAN__"
# ملف تعريف adversary (الموجة السادسة — توصية نشر 3): حدود أشد + بيئة
# فارغة + محاولة عزل حاوية عند توفر bubblewrap — كل شيء معلن في الناتج
_PROFILES = ("adversary", "standard")
_ADVERSARY_MEMORY_MB = 64
_ADVERSARY_NOFILE = 32

# قالب عدّاء الحصن: يعاد بناء الحواجز داخل العملية الفرعية نفسها.
_RUNNER = r'''
import base64, builtins, contextlib, io, json, signal, sys
TIMEOUT = __TIMEOUT__
ALLOWED = frozenset(__ALLOWED__)
try:
    import resource
    _MB = __MEMMB__ * 1024 * 1024
    for _res, _lim in ((resource.RLIMIT_AS, (_MB, _MB)),
                       (resource.RLIMIT_CPU, (TIMEOUT + 1, TIMEOUT + 1)),
                       (resource.RLIMIT_FSIZE, (0, 0)),
                       (resource.RLIMIT_NOFILE,
                        (__NOFILE__, __NOFILE__))):
        try:
            resource.setrlimit(_res, _lim)
        except Exception:
            pass
except ImportError:
    pass

def _guard_import(name, globals=None, locals=None, fromlist=(), level=0):
    root = name.split(".")[0]
    if root not in ALLOWED:
        raise ImportError("وحدة غير مسموحة داخل الحصن: " + root
                          + " — القائمة البيضاء: " + repr(sorted(ALLOWED)))
    return __import__(name, globals, locals, fromlist, level)

_drop = ("open", "eval", "exec", "compile", "input", "breakpoint",
         "vars", "globals", "locals", "getattr", "setattr", "delattr",
         "help", "exit", "quit")
_env = {k: v for k, v in builtins.__dict__.items() if k not in _drop}
_env["__import__"] = _guard_import
_env["__name__"] = "__main__"
_env["__builtins__"] = _env

class _Alarm(BaseException):
    pass

def _on_alarm(*_a):
    raise _Alarm("حصن: انتهى الوقت المعلن")

signal.signal(signal.SIGALRM, _on_alarm)
signal.alarm(max(1, int(TIMEOUT)))

_src = base64.b64decode("__CODE_B64__").decode("utf-8")
_out, _err = io.StringIO(), io.StringIO()
_error = None
try:
    with contextlib.redirect_stdout(_out), contextlib.redirect_stderr(_err):
        exec(compile(_src, "user_code", "exec"), _env)
except BaseException as _exc:
    _error = type(_exc).__name__ + ": " + str(_exc)
sys.stdout.write("__RASAN__" + json.dumps({
    "stdout": _out.getvalue()[:__MAXOUT__],
    "stderr": _err.getvalue()[:__MAXERR__],
    "error": _error,
}, ensure_ascii=False))
'''


def _static_guard(code: str) -> None:
    """الحاجب الثابت: يرفض قبل أي تنفيذ برسالة تصلح المسار."""
    try:
        tree = ast.parse(code, mode="exec")
    except SyntaxError as exc:
        raise ValueError(
            f"الكود فيه خطأ صياغة في السطر {exc.lineno}: {exc.msg} — "
            f"أصلحه وأعد الإرسال")
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                root = a.name.split(".")[0]
                if root not in _ALLOWED_MODULES:
                    raise ValueError(
                        f"الاستيراد '{a.name}' غير مسموح داخل الحصن — "
                        f"القائمة البيضاء المعلنة: "
                        f"{sorted(_ALLOWED_MODULES)}")
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if root not in _ALLOWED_MODULES:
                raise ValueError(
                    f"الاستيراد من '{node.module}' غير مسموح داخل الحصن — "
                    f"القائمة البيضاء المعلنة: {sorted(_ALLOWED_MODULES)}")
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("__"):
                raise ValueError(
                    f"الوصول لخاصية داخلية '{node.attr}' مرفوض — الخصائص "
                    f"التي تبدأ بـ '__' خارج عقد الحصن")
        elif isinstance(node, ast.Name):
            if node.id.startswith("__"):
                raise ValueError(
                    f"الاسم '{node.id}' يبدأ بـ '__' ومرفوض — كود الحصن "
                    f"لا يلمس الدواخل")
        elif isinstance(node, ast.Call):
            f = node.func
            if isinstance(f, ast.Name) and f.id in _FORBIDDEN_CALLS:
                raise ValueError(
                    f"الاستدعاء '{f.id}()' مرفوض داخل الحصن — احسب بلا "
                    f"ملفات أو تنفيذ متداخل، واطبع الناتج بـ print()")


def _build_runner(code: str, timeout_s: int,
                  mem_mb: int = _MEMORY_MB, nofile: int = 64) -> str:
    """تركيب عدّاء الحصن مع الكود المضمّن base64 (بلا قراءة ملفات داخلياً)."""
    return (_RUNNER
            .replace("__TIMEOUT__", str(timeout_s))
            .replace("__ALLOWED__", repr(sorted(_ALLOWED_MODULES)))
            .replace("__MEMMB__", str(mem_mb))
            .replace("__NOFILE__", str(nofile))
            .replace("__CODE_B64__", base64.b64encode(
                code.encode("utf-8")).decode("ascii"))
            .replace("__MAXOUT__", str(_MAX_STDOUT))
            .replace("__MAXERR__", str(_MAX_STDERR)))


def _code_run(code: str, timeout_s: int = 5,
              profile: str = "standard") -> Dict[str, Any]:
    """تنفيذ كود Python داخل الحصن — أداة 'code_run' في السجل.

    profile="adversary" للخصم المتعمد: ذاكرة 64MB وملفات مفتوحة 32
    وبيئة فارغة وجلسة جديدة، مع عزل حاوية bubblewrap (unshare-all)
    عند توفره — وغيابه يُعلن في الناتج لا يُخفى.
    """
    t0 = time.time()
    profile = str(profile or "standard")
    if profile not in _PROFILES:
        raise ValueError(
            f"ملف تعريف الحصن غير معروف: '{profile}' — المتاح: "
            f"{sorted(_PROFILES)} — adversary للخصم المتعمد بحدود أشد")
    adv = profile == "adversary"
    mem_mb = _ADVERSARY_MEMORY_MB if adv else _MEMORY_MB
    nofile = _ADVERSARY_NOFILE if adv else 64
    if not code or not code.strip():
        raise ValueError("الكود فارغ — أرسل كود Python واطبع الناتج "
                         "بـ print() مثل: print(2+3)")
    if "\x00" in code:
        raise ValueError("الكود يحوي بايتاً صفرياً — أرسل نصاً نظيفاً")
    if len(code) > _MAX_CODE:
        raise ValueError(f"طول الكود {len(code)} يتجاوز الحد {_MAX_CODE} "
                         f"— قسّمه على عدة استدعاءات")
    if not isinstance(timeout_s, bool) and timeout_s > _MAX_TIMEOUT_S:
        raise ValueError(f"سقف الوقت {timeout_s} يتجاوز الحد "
                         f"{_MAX_TIMEOUT_S} ثانية — الحدود معلنة ولا "
                         f"تُتجاوز")
    _static_guard(code)
    runner = _build_runner(code, timeout_s, mem_mb=mem_mb, nofile=nofile)
    bwrap = shutil.which("bwrap") if adv else None
    with tempfile.TemporaryDirectory(prefix="rasan-sbx-") as td:
        rp = os.path.join(td, "runner.py")
        with open(rp, "w", encoding="utf-8") as fh:
            fh.write(runner)
        cmd = [sys.executable, "-I", rp]
        if bwrap:
            # عزل الحاوية المعلن: بلا شبكة ولا PID ولا mount جديد —
            # الجذر للقراءة فقط، ومجلد العمل المؤقت (td) يُركّب على نفسه
            # قابلاً للكتابة. لا نستخدم --tmpfs /tmp لأن td قابع داخل
            # /tmp؛ تركيب tmpfs فوقه يمحو المسار فيفشل --chdir (issue #1).
            cmd = [bwrap, "--unshare-all", "--die-with-parent",
                   "--ro-bind", "/", "/", "--proc", "/proc",
                   "--dev", "/dev",
                   "--bind", td, td,
                   "--chdir", td] + cmd
        try:
            proc = subprocess.run(
                cmd, cwd=td, input=b"", stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, timeout=timeout_s + 2,
                env={} if adv else None, start_new_session=adv)
        except subprocess.TimeoutExpired:
            raise ValueError(
                f"تجاوز الكود سقف الوقت {timeout_s} ثانية حتى بعد قتل "
                f"العملية — قسّم المهمة أو ارفع timeout_s حتى "
                f"{_MAX_TIMEOUT_S}")
    out = proc.stdout.decode("utf-8", "replace")
    pos = out.rfind(_MARKER)
    if proc.returncode != 0 or pos < 0:
        err = proc.stderr.decode("utf-8", "replace")[-600:].strip()
        raise ValueError(
            f"توقف الحصن قبل إكمال الكود (رمز الخروج {proc.returncode}) "
            f"— التفصيل: {err or 'بلا مخرجات'}")
    payload = json.loads(out[pos + len(_MARKER):])
    if payload.get("error"):
        raise ValueError(
            f"الكود توقف بخطأ: {payload['error']} — أصلحه وأعد الإرسال؛ "
            f"المخرجات قبل الخطأ في حقل stdout")
    stdout: str = payload.get("stdout", "")
    isolation = "عملية فرعية -I + مجلد مؤقت + stdin مقفول"
    if adv:
        isolation += (" + العزل عبر حاوية bwrap: unshare-all" if bwrap
                      else " — bubblewrap غير مثبت على هذا الجهاز: العزل "
                           "process-level معلن، وعزل الحاوية الكامل يتطلب "
                           "تثبيته أو نشراً بحاوية خارجية")
    result: Dict[str, Any] = {
        "stdout": stdout,
        "exit_code": 0,
        "elapsed_ms": round(1000 * (time.time() - t0), 2),
        "sandbox": {
            "profile": profile,
            "isolated_process": True,
            "isolation": isolation,
            "memory_mb": mem_mb,
            "open_files_limit": nofile,
            "timeout_s": timeout_s,
            "file_writes": "ممنوعة (RLIMIT_FSIZE=0)",
            "network": "خارج القائمة البيضاء",
            "allowed_modules": sorted(_ALLOWED_MODULES),
        },
    }
    if not stdout.strip():
        result["note"] = "لا مخرجات — الكود يُنتج نتيجته عبر print()"
    return result


def allowed_modules() -> List[str]:
    """القائمة البيضاء المعلنة — للمخطِّط وللاختبارات."""
    return sorted(_ALLOWED_MODULES)
