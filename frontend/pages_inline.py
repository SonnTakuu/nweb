"""页面文件内联：nweb.tpl.html 里的 /*{{PAGE:文件#段}}*/ 占位原样换回 pages/ 下同名文件的同名段（构建和读模板源码的检查、测试共用，产物逐字节不变）。"""
import re
from pathlib import Path

PAGES = Path(__file__).resolve().parent / "pages"
SEG = re.compile(r"/\*@@seg:(\w+)\*/\n(.*?)(?=/\*@@seg:|\Z)", re.S)


def inline_pages(html):
    segs = {}
    for p in sorted(PAGES.glob("*.*")):
        if p.suffix in (".js", ".css"):
            for key, body in SEG.findall(p.read_text(encoding="utf-8")):
                segs[p.name + "#" + key] = body.removesuffix("\n")
    return re.sub(r"/\*\{\{PAGE:([\w.\-]+#\w+)\}\}\*/", lambda m: segs[m[1]], html)


def read_template(path):
    return inline_pages(Path(path).read_text(encoding="utf-8"))
