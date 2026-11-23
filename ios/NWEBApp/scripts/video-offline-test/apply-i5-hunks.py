#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把视频离线（I5）对共享文件的改动打到一个 NWEBApp 目录上（合并用；可重复运行，已经打过的会跳过）。

用法：python3 apply-i5-hunks.py <NWEBApp 工程目录，例如 kit-staging/ios/NWEBApp>
只改 5 个共享 Swift 文件（每处都是「在某行前 / 后插入」或一处小替换，锚点见下）；新文件（NWEBApp/VideoOffline/、scripts/video-offline-*）
和快捷指令文案（scripts/gen-intent-strings.py 的 I5 段 → 重新生成 Intents/*.lproj/Localizable.strings）另外拷，见 ios/VIDEO-OFFLINE.md §9。
"""
import os, sys

root = sys.argv[1]
src = os.path.join(root, 'NWEBApp')
changed = []

def patch(name, hunks):
    p = os.path.join(src, name)
    s = open(p, encoding='utf-8').read()
    orig = s
    for marker, anchor, new, mode in hunks:
        if marker in s:
            continue                                   # 已经打过
        n = s.count(anchor)
        if n != 1:
            sys.exit(f'{name}: anchor found {n} times (need exactly 1):\n{anchor}')
        if mode == 'after': s = s.replace(anchor, anchor + new)
        elif mode == 'before': s = s.replace(anchor, new + anchor)
        elif mode == 'replace': s = s.replace(anchor, new)
    if s != orig:
        open(p, 'w', encoding='utf-8').write(s)
        changed.append(name)

# ① AppDelegate / 后台刷新
patch('BackgroundSync.swift', [
    ('VideoStore.shared.start()',
     '        BackupEngine.shared.start()             // 照片备份引擎（N1）：接回后台会话、观察相册变化\n',
     '        VideoStore.shared.start()               // 视频离线（I5）：接回两个后台下载会话\n', 'after'),
    ('identifier.hasPrefix(VideoStore.sessionBase)',
     '        } else {\n            OfflineStore.shared.attachBackgroundEvents(',
     '        } else if identifier.hasPrefix(VideoStore.sessionBase) {   // 视频离线的两个会话（I5）：….offline.video / ….offline.video.smart\n'
     '            VideoStore.shared.attachBackgroundEvents(identifier: identifier, completion: completionHandler)\n', 'before'),
    ('VideoStore.shared.backgroundRun',
     '        BackupEngine.shared.runOnce(budget: kind == "refresh" ? 10 : nil, kind: "bg-" + kind) { _ in group.leave() }\n',
     '        // 视频离线（I5）：整部 / 这一季补新集、智能缓存取片单（处理型任务＝插电＋有网时每次都取）、补报离线进度、排下载\n'
     '        group.enter()\n'
     '        VideoStore.shared.backgroundRun(kind: kind, wait: kind == "process") { _ in group.leave() }\n', 'after'),
])

# ② 桥：播放器状态先给离线仓库看；video.offline.* 路由
patch('NativeBridge.swift', [
    ('VideoStore.shared.observePlayer',
     '        player.onState = { [weak host] payload in host?.emit("video.state", payload) }\n',
     '        player.onState = { [weak host] payload in\n'
     '            // 视频离线（I5）：本机文件的播放由原生记进度、联网后补报；带 local:true 告诉网页别再重复上报\n'
     '            var p = payload\n'
     '            if VideoStore.shared.observePlayer(payload) { p["local"] = true }\n'
     '            host?.emit("video.state", p)\n'
     '        }\n', 'replace'),
    ('VideoOfflineBridge.handle',
     '            if BackupBridge.handle(type: type, payload: payload, origin: backupOrigin,',
     '            // 视频离线（I5）：video.offline.*\n'
     '            if VideoOfflineBridge.handle(type: type, payload: payload, origin: backupOrigin.flatMap(URL.init(string:)), host: host, player: player,\n'
     '                                         reply: { reply($0) }, fail: { fail($0) }) { return }\n', 'before'),
])

# ③ 播放器：播本机文件
patch('NativePlayer.swift', [
    ('func playLocal(',
     '    /// 调试用（`-NWEBTestMedia <地址>`）',
     '    /// 视频离线（I5）：播本机已经下好的文件（`VideoStore` 的目录）。不带 Cookie；画中画、AirPlay、锁屏控制和在线播放一样。\n'
     '    /// `video.state` 的 url 是 file://…，外壳据此认出是离线播放（进度由原生记、联网后补报）。\n'
     '    func playLocal(file: URL, payload: [String: Any], from presenter: UIViewController) -> [String: Any] {\n'
     '        start(url: file, payload: payload, presenter: presenter, cookies: [])\n'
     '        return ["id": payload["id"] ?? NSNull(), "url": file.absoluteString, "local": true]\n'
     '    }\n\n', 'before'),
])

# ④ 自定义协议：nweb-offline://videos/<id>/thumb
patch('OfflineBundle.swift', [
    ('url.host == "videos"',
     '        if url.host == "sets" { return serveSet(task, url: url) }\n',
     '        // nweb-offline://videos/<条目 id>/thumb：视频离线仓库里的封面（VideoStore，I5）\n'
     '        if url.host == "videos" { return serveVideo(task, url: url) }\n', 'after'),
    ('func serveVideo(',
     '    private func respond(_ task: WKURLSchemeTask,',
     '    private func serveVideo(_ task: WKURLSchemeTask, url: URL) {\n'
     '        let seg = url.path.split(separator: "/").map(String.init)\n'
     '        guard seg.count == 2, VideoStore.safeID(seg[0]), seg[1] == "thumb" else {\n'
     '            return respond(task, url: url, status: 404, mime: "text/plain", data: Data("not found".utf8))\n'
     '        }\n'
     '        let key = ObjectIdentifier(task)\n'
     '        VideoStore.shared.read(id: seg[0], part: seg[1]) { [weak self] data, mime in\n'
     '            guard let self else { return }\n'
     '            if self.stopped.remove(key) != nil { return }\n'
     '            if let data { self.respond(task, url: url, status: 200, mime: mime, data: data) }\n'
     '            else { self.respond(task, url: url, status: 404, mime: "text/plain", data: Data("not found".utf8)) }\n'
     '        }\n'
     '    }\n\n', 'before'),
])

# ⑤ 外壳：事件、能力标记、调试菜单、诊断
patch('WebViewController.swift', [
    ('VideoStore.shared.onChange',
     '        OfflineStore.shared.onChange = { [weak self] status in self?.emit("offline.progress", status) }\n',
     '        VideoStore.shared.onChange = { [weak self] status in self?.emit("video.offline.progress", status) }   // 视频离线（I5）\n', 'after'),
    ('"videoOffline": VideoOfflineBridge.capability',
     '"backup": BackupBridge.capability',
     '"backup": BackupBridge.capability, "videoOffline": VideoOfflineBridge.capability', 'replace'),
    ('视频离线：智能缓存取一次片单',
     '        a.addAction(UIAlertAction(title: "照片备份：现在跑一轮", style: .default) { [weak self] _ in',
     '        a.addAction(UIAlertAction(title: "视频离线：智能缓存取一次片单", style: .default) { [weak self] _ in\n'
     '            VideoStore.shared.smartRefreshNow { res in\n'
     '                VideoStore.shared.status { st in\n'
     '                    let sm = st["smart"] as? [String: Any] ?? [:]\n'
     '                    let b = UIAlertController(title: "视频离线", message: "结果 \\(res)\\n状态 \\(st["st"] ?? "?") · 智能 \\(sm["done"] ?? 0)/\\(sm["items"] ?? 0) 个", preferredStyle: .alert)\n'
     '                    b.addAction(UIAlertAction(title: "好", style: .cancel))\n'
     '                    self?.present(b, animated: true)\n'
     '                    self?.dumpDiag(reason: "video-offline")\n'
     '                }\n'
     '            }\n'
     '        })\n', 'before'),
    ('VideoStore.shared.diag',
     '                DispatchQueue.main.async {\n'
     '                    var o = offline; o["_backup"] = backup\n'
     '                    self?.dumpDiag(reason: reason, offline: o, completion: completion)\n'
     '                }\n',
     '                VideoStore.shared.diag { video in                  // 视频离线（I5）：任务、条目、智能缓存的计划、后台会话\n'
     '                    DispatchQueue.main.async {\n'
     '                        var o = offline; o["_backup"] = backup; o["_video"] = video\n'
     '                        self?.dumpDiag(reason: reason, offline: o, completion: completion)\n'
     '                    }\n'
     '                }\n', 'replace'),
    ('out["videoOffline"] = v',
     '            if var o = out["offline"] as? [String: Any], let b = o.removeValue(forKey: "_backup") { out["offline"] = o; out["backup"] = b }\n',
     '            if var o = out["offline"] as? [String: Any], let v = o.removeValue(forKey: "_video") { out["offline"] = o; out["videoOffline"] = v }\n', 'after'),
])

print('patched:', ', '.join(changed) if changed else '(nothing; already applied)')
