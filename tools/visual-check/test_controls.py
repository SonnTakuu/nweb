"""T-148: the display check must catch a home-made switch whatever its class is called, and any new CSS that paints a selected state
without being registered. Run: <python with playwright> -m unittest tools/visual-check/test_controls.py   (VC_TOOL as in test_radius.py)

1. In the page (rules.controlSpec): the old family-journal "recommended / latest" strip is reported as switch-unregistered, also when it
   is renamed (the rule looks at what it is, not at `.seg`); the standard capsule + menu and the tab bar capsule are not.
2. In the source (config "controls"): the template as main drew it before T-147 (d04b3e6) fails on `.seg button`; the current tree passes.
"""
import importlib.util, json, os, subprocess, sys, tempfile, unittest

from test_radius import CSS, NEW, OLD, HERE, ROOT, chrome, env
from playwright.sync_api import sync_playwright

TABS = ('<div class="journal-tools"><div class="glass cap tabs" role="tablist" style="--i:0"><span class="pill"></span>'
        '<button type="button" role="tab" data-journal-mode="recommend" aria-selected="true">推荐</button>'
        '<button type="button" role="tab" data-journal-mode="chronological" aria-selected="false">按时间</button></div></div>')


class ControlRule(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tool = env("VC_TOOL")
        if not tool or not os.path.exists(os.path.join(tool, "checks.js")):
            raise unittest.SkipTest("VC_TOOL (Digitaq Developer tools/visual-check) is not set")
        cls.checks = open(os.path.join(tool, "checks.js"), encoding="utf-8").read()
        spec = importlib.util.spec_from_file_location("visual_check", os.path.join(tool, "visual_check.py"))
        cls.vc = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.vc)
        cls.cfg = json.load(open(os.path.join(HERE, "nweb.json"), encoding="utf-8"))
        cls.pw = sync_playwright().start()
        cls.br = cls.pw.chromium.launch(executable_path=chrome())

    @classmethod
    def tearDownClass(cls):
        cls.br.close(); cls.pw.stop()

    def kinds(self, body):
        pg = self.br.new_page(viewport={"width": 402, "height": 700})
        pg.set_content("<style>%s.tabs{position:relative;display:flex}.pill{position:absolute}</style>%s" % (CSS, body))
        res = pg.evaluate(self.checks, {"controlSpec": self.cfg["rules"]["controlSpec"]})
        pg.close()
        return [i["kind"] for i in res["issues"] if i["kind"] in ("switch-unregistered", "menu-unregistered", "panel-unregistered", "height-off-spec")]

    def test_old_family_journal_switch_is_caught(self):
        self.assertEqual(["switch-unregistered"], self.kinds(OLD))

    def test_caught_under_any_class_name(self):
        self.assertEqual(["switch-unregistered"], self.kinds(OLD.replace('class="seg"', 'class="jmode"')))

    def test_standard_parts_pass(self):
        self.assertEqual([], self.kinds(NEW))
        self.assertEqual([], self.kinds(TABS))

    def test_source_check_catches_old_template(self):
        old = subprocess.run(["git", "-C", ROOT, "show", "d04b3e6:frontend/nweb.tpl.html"], capture_output=True, text=True)
        if old.returncode != 0:
            self.skipTest("commit d04b3e6 not available")
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "nweb.tpl.html"), "w", encoding="utf-8").write(old.stdout)
            cfg = {"controls": {"sources": ["nweb.tpl.html"], "registry": self.cfg["controls"]["registry"]}}
            got = self.vc.control_registry(cfg, os.path.join(d, "cfg.json"))
        self.assertIn(".seg button", " ".join(i["msg"] for i in got))

    def test_source_check_passes_on_this_tree(self):
        self.assertEqual([], self.vc.control_registry(self.cfg, os.path.join(HERE, "nweb.json")))

    def test_config_turns_the_rules_on(self):
        self.assertTrue(self.cfg["rules"].get("controlSpec"))
        self.assertTrue(self.cfg["controls"]["registry"])


if __name__ == "__main__":
    unittest.main()
