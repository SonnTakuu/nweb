#!/usr/bin/env python3
"""照片智能（I7）模拟器端到端验证。前提：photoai-sim-test.sh install / media / server / launch 都做过。
用法：python3 e2e.py [origin] [manifest.json]
做什么：等分析完 → 核对分组 / 选优 / 卡片 / 推荐 / 缩略图 → 打开备份，看缓传和上传头 → 报体检 → 发动态（小图＋优先上传）。
甄选删除（要在系统确认框里点「删除」）单独用 `e2e.py … cull` 跑。"""
import json, sys, time, urllib.request
from datetime import datetime, timezone

ORIGIN = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1].startswith('http') else 'http://127.0.0.1:9287'
MAN = next((a for a in sys.argv[1:] if a.endswith('.json')), None)
MODE = sys.argv[-1] if sys.argv[-1] in ('cull', 'cellular', 'main') else 'main'
ok = bad = 0
def check(c, msg):
    global ok, bad
    print(('  ok   ' if c else '  FAIL ') + msg); ok += c; bad += (not c)
def get(p): return urllib.request.urlopen(ORIGIN + p, timeout=10).read().decode()
seen = 0
def call(t, p=None, tag=None, wait=60):
    global seen
    tag = tag or ('%s-%f' % (t, time.time()))
    urllib.request.urlopen(urllib.request.Request(ORIGIN + '/__push', json.dumps({'t': t, 'p': p or {}, 'tag': tag}).encode(), method='POST'), timeout=10)
    end = time.time() + wait
    while time.time() < end:
        for line in get('/__logs').splitlines():
            x = json.loads(line)['x']
            if x.get('tag') == tag: return x
        time.sleep(0.5)
    raise SystemExit('timeout waiting for %s' % t)
def events(kind):
    return [json.loads(l)['x'] for l in get('/__logs').splitlines() if json.loads(l)['x'].get('ev') == kind]

man = json.load(open(MAN)) if MAN else []
def iso(s): return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()
byTime = {round(iso(m['t'])): m for m in man}
names = {}
exams = {}
def name(lid):
    if lid not in names:
        x = call('photoai.exam', {'localId': lid})['r']
        exams[lid] = x
        t = iso(x['takenAt'])
        # 连拍 0.4 秒一张，takenAt 只到秒：取同一秒内、还没被用掉的、时间最早的那张
        used = set(names.values())
        c = sorted((m for m in man if abs(iso(m['t']) - t) < 1.0 and m['file'] not in used), key=lambda m: iso(m['t']))
        names[lid] = c[0]['file'] if c else '?' + lid[:8]
    return names[lid]
def name_group(g):
    for l in g['members']: name(l)          # 成员按时间排，依次取
    return [names[l] for l in g['members']]

print('1. 开始分析并等完（App 以 -NWEBPhotoAIAuto 0 启动时不会自己开始）')
call('photoai.run')
t0 = time.time()
while True:
    st = call('photoai.status')['r']
    if st['phase'] == 'idle' and st['counts']['pending'] == 0 and st['counts']['done'] > 0: break
    if time.time() - t0 > 300: raise SystemExit('analysis did not finish: %s' % st)
    time.sleep(2)
tm = st['timing']
print('  照片 %s，体检完 %s，跳过 %s；每张中位 %s ms、p90 %s ms、取图中位 %s ms、设备 %s；用时 %.0f 秒' % (st['counts']['total'], st['counts']['done'], st['counts']['skipped'], tm['medianMs'], tm['p90Ms'], tm['decodeMedianMs'], tm['dev'], time.time() - t0))
check(st['counts']['failed'] == 0, '没有体检失败')

if MODE == 'main':
    print('2. 分组与选优')
    gs = call('photoai.groups', {'status': 'all', 'limit': 200})['r']['groups']
    mine = []
    for g in gs:
        files = name_group(g)
        if any(f.endswith('.jpg') and f[0] in 'ABC' for f in files): mine.append((g, files))
        print('  %s %s 留 %s 理由 %s' % (g['kind'], [f[:2] for f in files], [name(l)[:2] for l in g['picks']], {name(k)[:2]: v for k, v in g['reasons'].items()}))
    for G, n in (('A', 6), ('B', 4), ('C', 3)):
        g = next(((g, f) for g, f in mine if f[0].startswith(G)), None)
        check(g is not None and sorted(x[0] for x in g[1]) == [G] * n and len(g[1]) == n, '组 %s 正好 %d 张' % (G, n))
        if g:
            bads = {m['file'] for m in man if m.get('group') == G and m.get('bad')}
            check(not ({name(l) for l in g[0]['picks']} & bads), '组 %s 没选糊 / 暗的（选了 %s）' % (G, [name(l) for l in g[0]['picks']]))
    aesv = {round((exams[l].get('exam') or {}).get('aes') or 0, 4) for l in names}
    simjunk = len(aesv) == 1
    if simjunk: print('  ！模拟器上美学分全是同一个值 %s（没有神经引擎，模型输出无效）：下面依赖分数的检查跳过' % aesv)
    print('3. 卡片')
    cards = call('photoai.cards')['r']['cards']
    for c in cards: print('  %s %s %s | %s' % (c['kind'], c['id'][:24], c['title'], c['subtitle']))
    check(any(c['kind'] == 'cull' and c['day'] == '2026-11-15' for c in cards), '有 11-15 的甄选卡')
    if not simjunk:
        check(any(c['kind'] == 'memory' for c in cards), '有回忆卡')
        check(cards and cards[0]['kind'] == 'memory', '回忆卡排在前面')
    cull = next((c for c in cards if c['kind'] == 'cull' and c['day'] == '2026-11-15'), None)
    if cull:
        d = call('photoai.card.open', {'id': cull['id']})['r']
        exp = sum(len(g['members']) - len(g['keep']) for g in d.get('groups', []))
        check(len(d.get('groups', [])) == 2 and d['counts']['drop'] == exp, '11-15 甄选卡：2 组、可以省下 %s 张（各组非保留之和 %d）' % (d['counts']['drop'], exp))
    mem = next((c for c in cards if c['kind'] == 'memory'), None)
    if mem:
        d = call('photoai.card.open', {'id': mem['id']})['r']
        print('  回忆卡推荐：%s（pool %d 张）' % ([name(l)[:2] for l in d['picks']], len(d['pool'])))
        if not simjunk: check(not any(name(l).startswith('U0') or 'blur' in name(l) or 'dark' in name(l) for l in d['picks']), '回忆卡里没有收据、糊的、暗的')
    print('4. 按时间段推荐')
    ms = call('photoai.moments', {'from': '2026-11-14T00:00:00+09:00', 'to': '2026-11-17T00:00:00+09:00', 'by': 'day'})['r']['moments']
    check([m['day'] for m in ms if m['count'] > 3][-2:] == ['2026-11-15', '2026-11-16'], '按天：11-15、11-16 两条')
    print('5. 缩略图')
    pick = mine[0][0]['picks'][0]
    th = call('photoai.thumb', {'localId': pick, 'size': 256})['r']
    check(th.get('type') == 'image/jpeg' and th.get('size', 0) > 2000, '缩略图 data: JPEG %s 字节' % th.get('size'))
    print('6. 备份：缓传「非最佳」、上传头')
    call('backup.permission.request')
    call('backup.configure', {'enabled': True, 'network': {'wifiOnly': False, 'photosCellular': True}})
    t1 = time.time()
    while time.time() - t1 < 90:
        bs = call('backup.status')['r']
        if bs['phase'] in ('idle', 'uploading') and bs['counts']['uploading'] == 0 and time.time() - t1 > 8: break
        time.sleep(3)
    state = json.loads(get('/__state'))
    ups = {u['localId']: u for u in state['uploads']}
    print('  服务器收到 %d 个原件；优先级 %s；体检头 %s' % (len(ups), sorted({u['priority'] for u in ups.values()}), sorted({str(u['intel']) for u in ups.values()})))
    held = [l for g, f in mine for l in g['members'] if l not in g['keep']]
    check(held and not any(l in ups for l in held), '待甄选组里「非最佳」的 %d 张一张没传（缓传）' % len(held))
    keeps = [l for g, f in mine for l in g['keep']]
    check(all(l in ups for l in keeps), '每组建议保留的都传了')
    check(all(u['intel'] in ('ready', 'sent') for l, u in ups.items() if l in names), '上传头 X-NWEB-Intel 是 ready / sent')
    print('7. 报体检')
    r = call('photoai.intel.upload', wait=90)['r']
    state = json.loads(get('/__state'))
    any_item = next(iter(state['intel'].values()), {})
    check(r.get('result') == 'ok' and len(state['intel']) >= st['counts']['done'], '体检全部报上去（%s 条，%s 批，绑上 %s 条）' % (len(state['intel']), state['intelBatches'], r.get('bound')))
    check(any_item.get('fpBytes') == 1536 and any_item.get('rev', {}).get('aes') == 1 and 'takenAt' in any_item, '字段：fp 1536 字节、rev、takenAt')
    check(len(state['cards']) >= 2, '卡片摘要同步了 %d 张' % len(state['cards']))
    print('8. 发动态：小图＋优先上传（备份关掉也传）')
    call('backup.configure', {'enabled': False})
    two = held[:2]
    prep = call('photoai.publishPrep', {'localIds': two})['r']
    print('  publishPrep %s' % {k: prep[k] for k in ('network', 'wifiOnly', 'count', 'notUploaded', 'bytesOriginal', 'needsConsent')})
    pub = call('photoai.publish', {'localIds': two, 'mode': 'preview', 'allowCellular': True}, wait=90)['r']
    check(len(pub.get('previews', [])) == 2, '两张小图传上去了：%s' % [p['attachmentId'] for p in pub.get('previews', [])])
    t2 = time.time()
    while time.time() - t2 < 60:
        ps = call('photoai.post.status', {'localIds': two})['r']
        if ps['remaining'] == 0 and all(i['state'] == 'done' for i in ps['items']): break
        time.sleep(3)
    state = json.loads(get('/__state'))
    ups = {u['localId']: u for u in state['uploads']}
    check(all(ups.get(l, {}).get('priority') == 'post' for l in two), '原图在备份关着时也传了，头是 X-NWEB-Priority: post')
    pv = state['previews']
    check(all(p['jpeg'] and 10_000 < p['bytes'] < 1_500_000 for p in pv[-2:]), '小图是 JPEG（%s 字节；测试图是合成的，比真照片小）' % [p['bytes'] for p in pv[-2:]])

if MODE == 'cellular':
    print('C. 流量确认（App 以 -NWEBPhotoAINet cellular 启动、备份仅 Wi‑Fi）')
    call('backup.configure', {'enabled': False, 'network': {'wifiOnly': True}})
    gs = call('photoai.groups', {'status': 'open'})['r']['groups']
    done_ids = {i['localId'] for i in call('photoai.post.status', {'localIds': [l for g in gs for l in g['members']]})['r']['items'] if i['state'] == 'done'}
    one = [next(l for g in gs for l in reversed(g['members']) if l not in g['keep'] and l not in done_ids)]
    prep = call('photoai.publishPrep', {'localIds': one})['r']
    check(prep['network'] == 'cellular' and prep['needsConsent'], 'publishPrep 说要确认流量')
    n0 = len(json.loads(get('/__state'))['previews'])
    pub = call('photoai.publish', {'localIds': one, 'mode': 'preview'})['r']
    time.sleep(3)
    check(pub.get('needsConsent') and len(json.loads(get('/__state'))['previews']) == n0, '没给 allowCellular：什么都不传，回 needsConsent')
    check(any(e for e in events('photoai.cellular')), '发了 photoai.cellular 事件')
    ps = call('photoai.post.status', {'localIds': one})['r']['items'][0]
    check(ps['prio'] == 2 and not ps['cellular'], '原图排到队首（prio 2），仍然不许走流量')

if MODE == 'cull':
    print('D. 甄选删除：组 C（第二天的蒲公英）——请在模拟器的系统确认框里点「删除」')
    gs = call('photoai.groups', {'status': 'open'})['r']['groups']
    g = next(g for g in gs if name(g['members'][0]).startswith('C'))
    drop = [l for l in g['members'] if l not in g['keep']]
    st0 = json.loads(get('/__state'))
    r = call('photoai.cull', {'keep': g['keep'], 'drop': drop, 'cardId': 'cull-2026-11-16'}, wait=180)
    print('  返回 %s' % json.dumps(r.get('r') or r.get('err'), ensure_ascii=False)[:300])
    res = r.get('r') or {}
    if res.get('denied'): print('  （系统框里点了「不允许」）')
    else:
        check(sorted(res.get('deleted', [])) == sorted(drop), '删掉的正好是 %d 张「非最佳」' % len(drop))
        time.sleep(6)
        after = call('photoai.groups', {'status': 'all'})['r']['groups']
        gg = next((x for x in after if x['id'] == g['id']), None)
        check(gg is None or gg['status'] != 'open', '这组不再是待甄选')
        cards = call('photoai.cards')['r']['cards']
        check(not any(c['id'] == 'cull-2026-11-16' for c in cards), '11-16 的甄选卡消失了')
        x = call('photoai.exam', {'localId': drop[0]})
        check(not x['ok'], '删掉的照片已不在账本里')
        ps = call('photoai.post.status', {'localIds': drop})['r']
        check(all(i['state'] == 'none' for i in ps['items']), '也不在备份队列里')
    bad_try = call('photoai.cull', {'keep': [], 'drop': [g['keep'][0]]})
    check(not bad_try['ok'] and bad_try['err'] in ('not_in_group',), '删不在待甄选组里的照片被拒绝（%s）' % bad_try.get('err'))

print('\n%d 过 / %d 不过' % (ok, bad))
sys.exit(1 if bad else 0)
