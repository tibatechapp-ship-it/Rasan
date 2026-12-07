"""pdf_report — أداة PDF: توليد تقارير عربية مشكَّلة + قراءة أساسية.

التوليد: ReportLab + تشكيل arabic_reshaper + ترتيب bidi + خط DejaVuSans
(يدعم الأشكال العربية)، والكتابة داخل pdf_dir المحقون فقط. القراءة:
pypdf مع **قيد جذور قابل للضبط** (توصية نشر 1 من تقرير المراجعة) —
بتمرير roots تُحسم المسارات (resolve يفك الرمزية والصعود بـ../) ويُرفض
ما خارج الجذور **قبل أي قراءة** بـPermissionError برسالة تصلح المسار؛
وبلا roots فالقيد بلا جذور — سلوك المكتبة الافتراضي معلن، والنشر يضبط
الجذور عبر pdf_roots. المسار المزوَّر يُرفض برسالة تصلح المسار.
كل ناتج موثق: المسار، الصفحات، الحجم، هاش SHA-256 (8 خانات).
"""
from __future__ import annotations

import hashlib
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

_DEFAULT_FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"

try:
    import arabic_reshaper
    from bidi.algorithm import get_display
    _SHAPING_OK = True
except ImportError:
    _SHAPING_OK = False


def _ar(text: str) -> str:
    """تشكيل + اتجاه — سطر عربي جاهز للرسم في PDF."""
    if not _SHAPING_OK:
        raise RuntimeError(
            "مكتبتا التشكيل غير مثبتتين — أمر الإصلاح: "
            "pip install arabic-reshaper python-bidi")
    return get_display(arabic_reshaper.reshape(text))


def _slug(name: str) -> str:
    name = re.sub(r"\s+", "-", name.strip())[:60]
    name = re.sub(r"[^\w\u0600-\u06FF\-.]", "", name).strip("-.")
    return name or "report"


def _check_path(out_name: str, base: Path, mode: str) -> Path:
    if not out_name.lower().endswith(".pdf"):
        raise ValueError(f"الاسم '{out_name}' يجب أن ينتهي بـ .pdf — "
                         f"مثال: {out_name}.pdf")
    safe = _slug(out_name[:-4])
    path = base / f"{safe}.pdf"
    if mode == "read":
        if not path.exists():
            existing = sorted(p.name for p in base.glob("*.pdf"))[:8]
            raise FileNotFoundError(
                f"الملف '{path.name}' غير موجود في {base} — المتوفر: "
                f"{existing}")
    return path


def _tool_pdf_report(title: str, sections: List[Dict[str, Any]],
                     out_name: str = "",
                     pdf_dir: Optional[str] = None) -> Dict[str, Any]:
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import (Paragraph, SimpleDocTemplate, Spacer,
                                    Table, TableStyle)

    if not title or not title.strip():
        raise ValueError("العنوان فارغ — أرسل عنواناً للتقرير")
    if not sections or not isinstance(sections, list):
        raise ValueError("القسم فارغ — أرسل sections كقائمة، كل قسم "
                         "به: heading + text أو bullets أو rows")
    base = Path(pdf_dir) if pdf_dir \
        else Path(__file__).resolve().parents[1] / "reports" / "pdf"
    base.mkdir(parents=True, exist_ok=True)
    path = _check_path(out_name or f"{_slug(title)}.pdf", base, "write")

    pdfmetrics.registerFont(TTFont("DejaVu", _DEFAULT_FONT))

    def style(size: int, leading: int = 0) -> ParagraphStyle:
        return ParagraphStyle("s", fontName="DejaVu", fontSize=size,
                              leading=leading or int(size * 1.6))

    story: List[Any] = [Paragraph(_ar(title), style(16)), Spacer(1, 10)]
    for sec in sections:
        if not isinstance(sec, dict) or "heading" not in sec:
            raise ValueError("كل قسم قاموس فيه heading على الأقل — "
                             f"وصل: {sec!r}")
        story.append(Paragraph(_ar(str(sec["heading"])), style(13)))
        story.append(Spacer(1, 4))
        if sec.get("text"):
            story.append(Paragraph(_ar(str(sec["text"])), style(11)))
        for b in sec.get("bullets") or []:
            story.append(Paragraph("• " + _ar(str(b)), style(11)))
        rows = sec.get("rows")
        if rows:
            data = [[Paragraph(_ar(str(c)), style(9)) for c in row]
                    for row in rows]
            tbl = Table(data)
            tbl.setStyle(TableStyle([
                ("GRID", (0, 0), (-1, -1), 0.4, (0.6, 0.6, 0.6)),
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ("TOPPADDING", (0, 0), (-1, -1), 4),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
            ]))
            story.append(tbl)
        story.append(Spacer(1, 8))
    stamp = time.strftime("%Y-%m-%d")
    story.append(Spacer(1, 14))
    story.append(Paragraph(_ar(f"راسان AgentX — تقرير مولد آلياً — {stamp}"),
                           style(8, leading=12)))

    doc = SimpleDocTemplate(str(path), pagesize=A4,
                            title=title[:80])
    doc.build(story)
    data_bytes = path.read_bytes()
    from pypdf import PdfReader
    pages = len(PdfReader(str(path)).pages)
    return {"path": str(path), "bytes": len(data_bytes), "pages": pages,
            "sha256_8": hashlib.sha256(data_bytes).hexdigest()[:8]}


def _pdf_roots_violation(path: str, roots) -> Optional[str]:
    """فحص الجذور قبل الفتح — resolve يحسم الرمزية والصعود (../) أولاً؛
    None يعني داخل الجذور، ونص يعني رفضاً معلناً بلا أي قراءة."""
    try:
        rp = Path(path).resolve()
    except OSError as exc:
        return f"مسار غير قابل للحسم ({exc}) — أرسل مساراً مباشراً"
    allowed = []
    for r in roots:
        try:
            allowed.append(Path(r).resolve())
        except OSError:
            continue
    for a in allowed:
        if rp == a or a in rp.parents:
            return None
    return (f"القراءة خارج الجذور المسموحة: '{path}' — الجذور المضبوطة: "
            f"{[str(a) for a in allowed]} — ضبط الجذور عبر pdf_roots في "
            f"make_full_registry (وبلا ضبط فالقيد بلا جذور، معلن)")


def _tool_pdf_read(path: str,
                   roots: Optional[List[str]] = None) -> Dict[str, Any]:
    from pypdf import PdfReader
    if not path.lower().endswith(".pdf"):
        raise ValueError("القراءة مخصصة لملفات .pdf فقط — أرسل مساراً "
                         "ينتهي بـ .pdf")
    if roots:
        violation = _pdf_roots_violation(path, roots)
        if violation:
            raise PermissionError(violation)   # قبل أي قراءة
    src = Path(path)
    if not src.exists():
        raise FileNotFoundError(f"الملف '{path}' غير موجود — تأكد من "
                                f"المسار، أو استخدم ناتج pdf_report الذي "
                                f"يعيد path جاهزاً")
    reader = PdfReader(str(src))
    texts = [page.extract_text() or "" for page in reader.pages[:3]]
    return {"path": str(src), "pages": len(reader.pages),
            "chars_total": sum(len(t) for t in texts),
            "first_lines": [ln.strip() for t in texts
                            for ln in t.splitlines()[:2]][:4]}
