"""NWEB 字典校验（build.py 构建 nweb.html 前调用；也可单独跑：python3 i18n_check.py）。
检查：
 1. dict/en.json、zh.json、ja.json 都能解析，没有重复键；
 2. 三份的键集合完全一致；
 3. 每个键在三种语言里的 {变量} 名一致；
 4. 复数键成对：有 x.one 就要有 x.other，反之亦然；
 5. 模板里引用的每个键都存在：t("…")、K("…")、data-t="…"、data-ta="属性:…"、data-toast="…"；
    t("前缀."+变量) 这种拼出来的键，要求字典里至少有一个键以这个前缀开头；
 6. 模板（去掉注释、/*@data*/…/*@end*/ 假数据块）里不应再有中日文字符；确实要留的行写 @cjk-ok 并说明。
有错误就打印清单并以非零退出（构建失败）。没被引用的键只提示，不算错。"""
import json, re, sys, os
HERE = os.path.dirname(os.path.abspath(__file__))
LANGS = ["en", "zh", "ja"]
CJK = re.compile(r"[぀-ヿ㐀-䶿一-鿿豈-﫿！-｠　-〿]")
VAR = re.compile(r"\{([\w.]+)\}")

def load():
    D, errs = {}, []
    for l in LANGS:
        p = os.path.join(HERE, "dict", l + ".json")
        def hook(pairs, l=l):
            seen = {}
            for k, v in pairs:
                if k in seen: errs.append(f"[{l}] 重复的键: {k}")
                seen[k] = v
            return seen
        try:
            D[l] = json.load(open(p, encoding="utf-8"), object_pairs_hook=hook)
        except Exception as e:
            errs.append(f"[{l}] {p} 解析失败: {e}"); D[l] = {}
    return D, errs

def blank(m):  # 换成同样多的换行，保持行号
    return re.sub(r"[^\n]", " ", m.group(0))

def check(tpl):
    D, errs = load()
    warns = []
    keys = {l: set(D[l]) for l in LANGS}
    allk = set().union(*keys.values())
    for l in LANGS:
        miss = sorted(allk - keys[l])
        for k in miss: errs.append(f"[{l}] 缺键: {k}（其他语言有）")
    for k in sorted(allk):
        vs = {l: set(VAR.findall(D[l][k])) for l in LANGS if k in D[l]}
        if len({frozenset(v) for v in vs.values()}) > 1:
            errs.append(f"变量不一致: {k} → " + "; ".join(f"{l}:{sorted(v)}" for l, v in vs.items()))
        if k.endswith(".one") and k[:-4] + ".other" not in allk: errs.append(f"复数缺 .other: {k}")
        if k.endswith(".other") and k[:-6] + ".one" not in allk: errs.append(f"复数缺 .one: {k}")
        for l in LANGS:
            if k in D[l] and not str(D[l][k]).strip(): errs.append(f"[{l}] 空文案: {k}")
    # 模板引用
    used, prefixes = set(), set()
    code = re.sub(r"/\*.*?\*/", blank, tpl, flags=re.S)
    tpl0, tpl = tpl, code
    for m in re.finditer(r'\b[tK]\(\s*"([A-Za-z][\w.]*)"\s*[,)]', tpl): used.add(m.group(1))
    for m in re.finditer(r'\bt\(\s*"([A-Za-z][\w.]*\.)"\s*\+', tpl): prefixes.add(m.group(1))
    for m in re.finditer(r'\bt\(([^()]*?)\?\s*"([A-Za-z][\w.]*)"\s*:\s*"([A-Za-z][\w.]*)"', tpl): used.update([m.group(2), m.group(3)])
    for m in re.finditer(r'data-t="([^"]+)"', tpl): used.add(m.group(1))
    for m in re.finditer(r'data-toast="([^"]+)"', tpl): used.add(m.group(1))
    for m in re.finditer(r'data-ta="([^"]+)"', tpl):
        for part in m.group(1).split(";"):
            if ":" in part: used.add(part.split(":", 1)[1])
    def exists(k): return k in keys["en"] or (k + ".other") in keys["en"]
    for k in sorted(used):
        if k.startswith("svc."): 
            if k not in keys["en"]: errs.append(f"模板用到不存在的服务名键: {k}")
            continue
        if not exists(k): errs.append(f"模板用到的键不存在: {k}")
    for p in sorted(prefixes):
        if not any(k.startswith(p) for k in keys["en"]): errs.append(f"模板拼接的键前缀在字典里一个也没有: {p}")
    unused = sorted(k for k in keys["en"] if not (k in used or any(k.startswith(p) for p in prefixes)
                    or re.sub(r"\.(one|other)$", "", k) in used or k.startswith("svc.")))
    if unused: warns.append(f"字典里没被模板直接引用的键 {len(unused)} 个（可能经变量拼接使用）: " + ", ".join(unused[:30]) + (" …" if len(unused) > 30 else ""))
    # 残留中日文
    tpl = tpl0
    src = tpl
    src = re.sub(r"/\*@data\*/.*?/\*@end\*/", blank, src, flags=re.S)
    src = re.sub(r"/\*.*?\*/", blank, src, flags=re.S)
    src = re.sub(r"<!--.*?-->", blank, src, flags=re.S)
    raw = tpl.split("\n")
    for i, line in enumerate(src.split("\n"), 1):
        if CJK.search(line) and "@cjk-ok" not in raw[i - 1]:
            for m in CJK.finditer(line):
                a = max(0, m.start() - 30); errs.append(f"残留中日文 第 {i} 行: …{line[a:m.start()+30].strip()}…"); break
    return D, errs, warns

def main(tpl_path=os.path.join(HERE, "nweb.tpl.html")):
    import pages_inline   # 页面文件（pages/）里的字典引用、中日文残留也要查（T-411）
    D, errs, warns = check(pages_inline.read_template(tpl_path))
    for w in warns: print("i18n 提示:", w)
    if errs:
        print(f"i18n 校验失败，{len(errs)} 处：", file=sys.stderr)
        for e in errs: print("  - " + e, file=sys.stderr)
        sys.exit(1)
    print(f"i18n OK: {len(D['en'])} 个键 × {len(LANGS)} 种语言")
    return D

if __name__ == "__main__":
    main(*sys.argv[1:])
