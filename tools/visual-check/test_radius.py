"""T-147: the display check must catch a home-made segmented control (.seg) and corner radii outside the design spec.
Run: <python with playwright> -m unittest tools/visual-check/test_radius.py   (VC_TOOL = the Digitaq Developer visual-check folder, see local.env.example)

1. The family-journal "recommended / latest" switch as it was drawn before T-147 (a .seg strip) is reported; the standard text capsule that replaced it is not.
2. The generated config turns the rule on, and the frontend source has no `.seg` left to draw.
"""
import glob, json, os, re, subprocess, unittest
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))


def env(name):
    if os.environ.get(name):
        return os.environ[name]
    try:
        for line in open(os.path.join(HERE, "local.env"), encoding="utf-8"):
            if line.startswith(name + "="):
                return line.split("=", 1)[1].split("#")[0].strip().strip('"')
    except OSError:
        pass
    return ""


def chrome():
    e = env("VC_CHROMIUM")
    if e:
        return e
    c = sorted(glob.glob(os.path.expanduser("~/Library/Caches/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell")))
    return c[-1] if c else None


CSS = ("body{margin:0;font:17px -apple-system,sans-serif}.journal-tools{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:12px 16px}"
       ".glass{background:rgba(255,255,255,.55);box-shadow:0 2px 12px rgba(0,0,0,.14);border:0;color:#000}.cap{border-radius:999px}.txt{padding:0 18px;height:44px;font-weight:600}"
       ".seg{display:flex;padding:2px;border-radius:10px;background:rgba(120,120,128,.16)}"
       ".seg button{height:30px;padding:0 12px;border-radius:8px;font-size:14px;font-weight:600;min-height:44px;white-space:nowrap;border:0;background:transparent}"
       ".seg button[aria-pressed=true]{background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.14)}")
OLD = ('<div class="journal-tools"><div class="seg" role="group" aria-label="家庭记录"><button type="button" data-journal-mode="recommend" aria-pressed="true">推荐</button>'
       '<button type="button" data-journal-mode="chronological" aria-pressed="false">按时间</button></div>'
       '<button type="button" class="glass cap txt press" data-journal-tool="mine">我的手记</button></div>')
NEW = ('<div class="journal-tools"><button type="button" class="glass cap txt press segm" data-segm="journal-mode" aria-haspopup="menu">推荐</button>'
       '<button type="button" class="glass cap txt press" data-journal-tool="mine">我的手记</button></div>')


class RadiusRule(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tool = env("VC_TOOL")
        if not tool or not os.path.exists(os.path.join(tool, "checks.js")):
            raise unittest.SkipTest("VC_TOOL (Digitaq Developer tools/visual-check) is not set")
        cls.checks = open(os.path.join(tool, "checks.js"), encoding="utf-8").read()
        cls.pw = sync_playwright().start()
        cls.br = cls.pw.chromium.launch(executable_path=chrome())

    @classmethod
    def tearDownClass(cls):
        cls.br.close(); cls.pw.stop()

    def radius(self, body):
        pg = self.br.new_page(viewport={"width": 402, "height": 700})
        pg.set_content("<style>%s</style>%s" % (CSS, body))
        res = pg.evaluate(self.checks, {"radiusSpec": True})
        pg.close()
        return [i for i in res["issues"] if i["kind"].startswith("radius-")]

    def test_old_family_journal_switch_is_caught(self):
        got = self.radius(OLD)
        self.assertEqual(["radius-seg"], [i["kind"] for i in got])

    def test_standard_capsule_passes(self):
        self.assertEqual([], self.radius(NEW))

    def test_fixture_is_the_real_old_markup(self):                      # the old fixture must stay what main drew, or the test proves nothing
        old = subprocess.run(["git", "-C", ROOT, "show", "d04b3e6:frontend/work/family-journal.js"], capture_output=True, text=True)
        if old.returncode != 0:
            self.skipTest("commit d04b3e6 not available")
        self.assertIn("<div class=\"seg\" role=\"group\"", old.stdout)
        self.assertIn("data-journal-mode", old.stdout)

    def test_config_turns_the_rule_on(self):
        cfg = json.load(open(os.path.join(HERE, "nweb.json"), encoding="utf-8"))
        self.assertTrue(cfg["rules"].get("radiusSpec"))

    def test_frontend_has_no_seg_left(self):
        files = [os.path.join(ROOT, "frontend", "nweb.tpl.html")] + glob.glob(os.path.join(ROOT, "frontend", "work", "*.js")) + glob.glob(os.path.join(ROOT, "frontend", "work", "*.css")) + glob.glob(os.path.join(ROOT, "frontend", "pages", "*.js")) + glob.glob(os.path.join(ROOT, "frontend", "pages", "*.css"))
        for f in files:
            src = open(f, encoding="utf-8").read()
            self.assertIsNone(re.search(r'class=\\?"seg[ \\"]', src), f)
            self.assertIsNone(re.search(r"(^|[}\n,])\s*\.seg\b[^-]", src), f)


if __name__ == "__main__":
    unittest.main()
