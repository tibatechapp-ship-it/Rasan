import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import tempfile
import unittest

from rasan_agentx.projects import ProjectStore


class TestProjectStore(unittest.TestCase):
    def setUp(self):
        self.store = ProjectStore(tempfile.mkdtemp(prefix="rasan-proj-"))
        self.store.create("p1", "مشروع التجربة", owner="سارة")

    def test_duplicate_create_guides(self):
        with self.assertRaises(ValueError) as ctx:
            self.store.create("p1", "ثاني")
        self.assertIn("مسجل مسبقاً", str(ctx.exception))

    def test_add_and_complete_with_progress(self):
        self.store.add_task("p1", "t1", "جرد", priority="high")
        with self.assertRaises(ValueError):
            self.store.add_task("p1", "t1", "مكررة")   # معرف مكرر
        out = self.store.complete_task("p1", "t1")
        self.assertEqual(out["progress_pct"], 100.0)
        with self.assertRaises(ValueError):
            self.store.complete_task("p1", "t1")   # إكمال مزدوج

    def test_unknown_task_guides_with_existing_list(self):
        self.store.add_task("p1", "t1", "جرد")
        with self.assertRaises(ValueError) as ctx:
            self.store.complete_task("p1", "ghost")
        self.assertIn("t1", str(ctx.exception))

    def test_unknown_project_guides_with_ids(self):
        with self.assertRaises(FileNotFoundError) as ctx:
            self.store.status("nope")
        self.assertIn("p1", str(ctx.exception))

    def test_invalid_id_rejected(self):
        with self.assertRaises(ValueError):
            self.store.create("bad id!", "عنوان")

    def test_status_counts_overdue(self):
        self.store.add_task("p1", "t1", "متأخرة", due_days=-3)
        self.store.add_task("p1", "t2", "قادمة", due_days=10)
        status = self.store.status("p1")
        self.assertEqual(status["overdue"], 1)
        self.assertEqual(status["total"], 2)

    def test_list_projects(self):
        self.store.add_task("p1", "t1", "مهمة")
        listing = self.store.list_projects()
        self.assertEqual(listing["count"], 1)
        self.assertEqual(listing["projects"][0]["id"], "p1")


if __name__ == "__main__":
    unittest.main(verbosity=2)
