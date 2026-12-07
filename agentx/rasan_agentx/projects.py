"""projects — إدارة المشاريع: مخزن JSON ذري بأدوات ACI قابلة للتدقيق.

كل مشروع ملف واحد قابل للقراءة البشرية، وكل عملية تمر بتقييد المخطط
(السجل يفرضه) وتعيد حالة قابلة لإعادة الحساب: التقدم والفائت المحسوبان
حسابياً لا تخميناً.
"""
from __future__ import annotations

import json
import os
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

_PRIORITIES = ["low", "med", "high"]


class ProjectStore:
    """مخزن المشاريع: ملف JSON لكل مشروع داخل مجلد واحد."""

    def __init__(self, base_dir: Optional[str] = None) -> None:
        self.base = Path(base_dir or Path(__file__).resolve().parents[1]
                         / "projects")
        self.base.mkdir(parents=True, exist_ok=True)

    def _path(self, project_id: str) -> Path:
        if not re_ok(project_id):
            raise ValueError(
                f"معرف المشروع '{project_id}' غير صالح — المقبول: أحرف "
                f"لاتينية/عربية وأرقام و_- فقط، بلا مسافات")
        return self.base / f"{project_id}.json"

    def _load(self, project_id: str) -> Dict[str, Any]:
        path = self._path(project_id)
        if not path.exists():
            raise FileNotFoundError(
                f"المشروع '{project_id}' غير موجود — أنشئه أولاً بـ"
                f"project_create أو أرسل معرفاً من القائمة: {self.list_ids()}")
        return json.loads(path.read_text(encoding="utf-8"))

    def _save(self, project: Dict[str, Any]) -> None:
        path = self._path(project["id"])
        fd, tmp = tempfile.mkstemp(dir=str(self.base), suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(project, fh, ensure_ascii=False, indent=1)
        os.replace(tmp, path)   # كتابة ذرية: لا ملف نصف مكتوب

    # ------------------------------------------------------------ عمليات
    def create(self, project_id: str, title: str,
               owner: str = "") -> Dict[str, Any]:
        path = self._path(project_id)
        if path.exists():
            raise ValueError(
                f"المشروع '{project_id}' مسجل مسبقاً — اختر معرفاً آخر أو "
                f"أضف مهاماً له مباشرة")
        project = {"id": project_id, "title": title, "owner": owner,
                   "created_utc": datetime.now(timezone.utc).isoformat(),
                   "tasks": []}
        self._save(project)
        return {"project_id": project_id, "title": title,
                "note": "أُنشئ الملف واكتملت الكتابة الذرية"}

    def add_task(self, project_id: str, task_id: str, title: str,
                 priority: str = "med", due_days: int = 0) -> Dict[str, Any]:
        project = self._load(project_id)
        if any(t["id"] == task_id for t in project["tasks"]):
            raise ValueError(f"المهمة '{task_id}' موجودة في المشروع "
                             f"'{project_id}' — أكملها أو اختر معرفاً آخر")
        task = {"id": task_id, "title": title, "priority": priority,
                "done": False,
                "due": (date.today() + timedelta(days=due_days)).isoformat()
                if due_days else ""}
        project["tasks"].append(task)
        self._save(project)
        return {"project_id": project_id, "task_id": task_id,
                "total_tasks": len(project["tasks"])}

    def complete_task(self, project_id: str,
                      task_id: str) -> Dict[str, Any]:
        project = self._load(project_id)
        for t in project["tasks"]:
            if t["id"] == task_id:
                if t["done"]:
                    raise ValueError(f"المهمة '{task_id}' مكتملة مسبقاً — "
                                     f"لا إكمال مزدوج")
                t["done"] = True
                t["done_utc"] = datetime.now(timezone.utc).isoformat()
                self._save(project)
                return {"project_id": project_id, "task_id": task_id,
                        **self._status_of(project)}
        raise ValueError(f"المهمة '{task_id}' غير موجودة في '{project_id}' "
                         f"— المهام الحالية: "
                         f"{[t['id'] for t in project['tasks']]}")

    def _status_of(self, project: Dict[str, Any]) -> Dict[str, Any]:
        tasks = project["tasks"]
        done = sum(1 for t in tasks if t["done"])
        today = date.today().isoformat()
        overdue = sum(1 for t in tasks if t["due"] and t["due"] < today
                      and not t["done"])
        progress = round(100 * done / len(tasks), 1) if tasks else 0.0
        return {"total": len(tasks), "done": done,
                "progress_pct": progress, "overdue": overdue}

    def status(self, project_id: str) -> Dict[str, Any]:
        project = self._load(project_id)
        return {"project_id": project_id, "title": project["title"],
                **self._status_of(project),
                "tasks": [{"id": t["id"], "title": t["title"],
                           "priority": t["priority"], "done": t["done"],
                           "due": t["due"]} for t in project["tasks"]]}

    def list_ids(self) -> List[str]:
        return sorted(p.stem for p in self.base.glob("*.json"))

    def list_projects(self) -> Dict[str, Any]:
        items = []
        for pid in self.list_ids():
            s = self.status(pid)
            items.append({"id": pid, "title": s["title"],
                          "progress_pct": s["progress_pct"],
                          "total": s["total"]})
        return {"projects": items, "count": len(items)}


def re_ok(project_id: str) -> bool:
    import re
    return bool(re.fullmatch(r"[\w\u0600-\u06FF\-]{1,64}", project_id)) \
        and project_id not in {".", ".."}
