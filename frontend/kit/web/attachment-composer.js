/* Digitaq Kit — ui.attachment-tray（待发附件条）＋ mod.attachment-composer（输入框发附件：选照片／拍照／选文件、粘贴、拖入、上传进度与重传）
   出处：Developer／NWEB 聊天与看板的 b106「board attach」（frontend/nweb.tpl.html 的 ba* 一组，T-043）。11-30 sora-chat-parity 按「流用」抽成共用一份：
   Sora、Developer、NWEB 三处的输入框都引用这里，宿主只给「往哪传」「放哪」「说什么话」。
   用法：
     const tray = DQAttachComposer.create({
       upload(file, onProgress) → {p: Promise<{id, ...}>, abort()}   // 宿主的上传（聊天上传、/api/attachments 都行）；onProgress(0..1)
       accept(file) → true | 'type'              // 不收的种类回 'type'（默认全收）
       max: 10, maxBytes: 30 MB, onChange()      // 列表或状态变了：宿主重画（tray.html() 放回原处）
       labels: {...}（见 DEFAULT_LABELS，宿主可传自己的多语种文字）, icons: {x, alert, retry, file}
       preview(items, index)                     // 点了传好的那张：宿主开大图查看器（不给就不处理）
     });
     tray.add(files)；tray.html({cls, glass, id})；tray.click(e)（[data-bax] 去掉、[data-bapv] 重传或预览，处理了回 true）；
     tray.ready()（有附件且都传完）；tray.take()（取走传好的，发送用）；tray.restore(items)（没发出去放回）；tray.note(text)；tray.list
     DQAttachComposer.pick({accept, capture, multiple}, onFiles, open?)  // 选照片：accept 'image/*'；拍照：capture 'environment'；选文件：不给 accept
     DQAttachComposer.filesOf(dataTransfer)  // 粘贴、拖入里的文件
     DQAttachComposer.hasFiles(dataTransfer, accept?)  // 拖着的东西里有没有能收的文件（拖入时描框用）
   外观：shared/attachment-composer.css（.batr／.bas／.ba1…，60pt 缩略、44pt 去掉键、上传进度环、失败重传角标、状态一行 .bamsg）；
   条在页面里的位置（输入行上方、窗口里）由宿主定（如 .batr-b、.batr-w）。
   0.2.0（12-01 T-341，把 NWEB／Developer 比 Sora 多的能力并进来，素材库这份最全）：
     tray.hold(ctx, {go(items, ctx), back(ctx, n), voice})   // 「传完就发」：按了发送还有没传完的，先压住；全传好自动 go（取走传好的）；
                                                              // 有没传上的就 back（把压住的文字放回输入框，n＝没发出去的个数）；全去掉了也 back。
                                                              // voice:true ＝语音配图：录音停在预览等配图，没传上不放弃、点重传接着发，录音丢弃时宿主调 tray.unhold()
     tray.held / tray.unhold()
     DQAttachComposer.drafts(opts | key => opts)   // 卡片草稿：每张卡、每个窗口各一份待发条（key 如 'w:会话:卡号'、'b:会话'），切卡不丢、回来还在；
                                                    // .get(key)、.has(key)、.find(id)→{tray, item}、.keys()、.drop(key)
     DQAttachComposer.chunked({start, chunk, finish, parallel:3, tries:3})  // 分块续传：返回可直接当 upload 用的函数；
                                                    // start(file)→{id, chunkSize, totalChunks, received[]}（服务端认得的未完成上传原样回，已收的块跳过＝续传），
                                                    // chunk(id, i, blob, onP)→{p, abort}，finish(id)→结果；单块失败自动重试 tries 次，全停后点重传从断处接着传
     视频：it.video 首帧缩略＋时长角标（.badur，读 metadata，量不到就不显示）；accept 默认全收，宿主可只收 image/* 与 video/*。 */
const DQAttachComposer = (() => {
  const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const MB = 1048576;
  const DEFAULT_LABELS = {
    tray: (n) => `待发附件 ${n} 个`,
    item: (i, it, state) => `第 ${i} 个附件${it.img ? '' : '「' + it.name + '」'}（${state}）`,
    rm: (i, it) => `去掉第 ${i} 个附件`,
    up: '正在上传', ok: '已传好', fail: '没传上，点一下重传', bad: (why) => `传不了：${why}`,
    lineFail: (n) => `${n} 个没传上，点一下重传`, lineBad: (n) => `${n} 个传不了`,
    wait: '传完就发出去', notSent: (n) => `${n} 个附件没传上，先重传或去掉再发`,
    eType: (n) => `${n} 个不是能发的种类`, eBig: (n, mb) => `${n} 个超过 ${mb}MB`, eMany: (n) => `一次最多带 ${n} 个`,
    whyBig: (mb) => `超过 ${mb}MB`, whyType: '不是能发的种类', whyNet: '网络断了',
  };
  let seq = 0;
  const VERSION = '0.2.0';
  const dur = (s) => { s = Math.max(0, Math.round(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };

  function create(o = {}) {
    const max = o.max || 10;
    const maxBytes = () => (typeof o.maxBytes === 'function' ? o.maxBytes() : o.maxBytes) || 30 * MB;
    const L = (o.labels && typeof o.labels === 'object') ? { ...DEFAULT_LABELS, ...o.labels } : DEFAULT_LABELS;
    const I = o.icons || {};
    const list = [];
    list.note = null;
    let noteTimer = 0;
    const changed = () => { try { o.onChange && o.onChange(tray); } catch (_) { /* 宿主重画出错不影响上传 */ } };
    const find = (id) => list.find((x) => x.id === id) || null;
    const stateText = (it) => (it.st === 'up' ? L.up : it.st === 'ok' ? L.ok : it.st === 'bad' ? L.bad(why(it)) : L.fail);
    function why(it) {
      const e = it.err || {};
      if (e.status === 413 || e.code === 'file_too_large' || e.code === 'too_large') return L.whyBig(Math.floor(maxBytes() / MB));
      if (e.code === 'bad_file_type' || e.code === 'unsupported_type') return L.whyType;
      return (o.errText && o.errText(e)) || e.message || L.whyNet;
    }
    function progress(it) {
      const el = typeof document === 'object' && document.querySelector(`.ba1[data-baid="${it.id}"] .bapr`);
      if (el) el.style.setProperty('--p', it.p || 0);
    }
    function up(it) {
      it.st = 'up'; it.p = 0; it.err = null;
      let U;
      try { U = o.upload(it.f, (p) => { it.p = p; progress(it); }); } catch (e) { U = { p: Promise.reject(e), abort() {} }; }
      it.ab = U.abort;
      Promise.resolve(U.p).then((r) => {
        if (!find(it.id)) return;
        it.ab = null; it.st = 'ok'; it.p = 1; it.res = r || {}; it.fid = r && (r.id ?? r.file?.id ?? r.attachment?.id) || null;
        changed(); o.onUploaded && o.onUploaded(it);
        settle();
      }, (e) => {
        it.ab = null;
        if (!find(it.id) || (e && e.code === 'aborted')) return;
        it.err = e || {};
        it.st = e && (e.status === 413 || ['file_too_large', 'too_large', 'bad_file_type', 'unsupported_type', 'bad_request'].includes(e.code)) ? 'bad' : 'fail';
        if (held && !held.voice) { const h = held; held = null; release(h, 'back'); }
        changed(); o.onFailed && o.onFailed(it);
      });
    }
    // 「传完就发」：按发送那一刻的上下文（文字、卡、引用）压住，传完自动发；发不了就放回
    let held = null;
    function release(h, how) {
      if (!h) return;
      try {
        if (how === 'go') h.go && h.go(tray.take(), h.ctx);
        else { const n = list.filter((x) => x.st !== 'ok').length; h.back && h.back(h.ctx, n); }
      } catch (_) { /* 宿主出错不影响条 */ }
    }
    function settle() {
      if (!held) return;
      if (!list.length) { const h = held; held = null; release(h, 'back'); changed(); return; }
      if (list.every((x) => x.st === 'ok')) { const h = held; held = null; release(h, 'go'); changed(); }
    }
    const tray = {
      list,
      key: o.key || '',
      get held() { return held ? held.ctx : null; },
      /** 按了发送：都传好立刻 go；还有在传的先压住（条显示「传完就发出去」）；有没传上的回 false，宿主提示 */
      hold(ctx, h = {}) {
        if (!list.length) return false;
        if (!h.voice && list.some((x) => x.st === 'fail' || x.st === 'bad')) { tray.note(L.notSent ? L.notSent(tray.failed()) : L.lineFail(tray.failed())); return false; }
        held = { ctx, go: h.go, back: h.back, voice: !!h.voice };
        changed(); settle();
        return true;
      },
      unhold() { const h = held; held = null; if (h) changed(); return h ? h.ctx : null; },
      labels: L,
      find,
      stateText,
      why,
      add(files) {
        let bad = 0, big = 0, many = 0;
        [].forEach.call(files || [], (f) => {
          if (!f) return;
          const ok = o.accept ? o.accept(f) : true;
          if (ok !== true) { bad++; return; }
          if (f.size > maxBytes()) { big++; return; }
          if (list.length >= max) { many++; return; }
          const img = /^image\//.test(f.type || '');
          const it = { id: 'ba' + (++seq), f, name: f.name || (img ? 'image.png' : 'file'), type: f.type || 'application/octet-stream', size: f.size, img,
            video: /^video\//.test(f.type || ''), url: '', st: 'up', p: 0, fid: null, w: null, h: null, err: null };
          try { it.url = URL.createObjectURL(f); } catch (_) { it.url = ''; }
          if (it.video && it.url && typeof document === 'object') { try { const v = document.createElement('video'); v.preload = 'metadata'; v.muted = true; v.onloadedmetadata = () => { if (isFinite(v.duration)) { it.dur = v.duration; changed(); } v.removeAttribute('src'); }; v.src = it.url; } catch (_) { /* 量不到时长就不显示 */ } }
          if (img && it.url) { try { const im = new Image(); im.onload = () => { it.w = im.naturalWidth; it.h = im.naturalHeight; }; im.src = it.url; } catch (_) { /* 量不到尺寸无所谓 */ } }
          list.push(it); up(it);
        });
        const msg = [];
        if (bad) msg.push(L.eType(bad));
        if (big) msg.push(L.eBig(big, Math.floor(maxBytes() / MB)));
        if (many) msg.push(L.eMany(max));
        if (msg.length) tray.note(msg.join(' ')); else { list.note = null; changed(); }
        return { bad, big, many };
      },
      /** 一句要看得清的话（提示条一闪就没）：放在条下的状态行 8 秒，读屏会念（role=status） */
      note(text, ms = 8000) {
        list.note = text || null; clearTimeout(noteTimer);
        if (text) noteTimer = setTimeout(() => { if (list.note === text) { list.note = null; changed(); } }, ms);
        changed();
      },
      remove(id) {
        const it = find(id); if (!it) return;
        if (it.ab) try { it.ab(); } catch (_) { /* 已经停了 */ }
        list.splice(list.indexOf(it), 1);
        try { it.url && URL.revokeObjectURL(it.url); } catch (_) { /* 无所谓 */ }
        changed(); settle();
      },
      retry(id) { const it = find(id); if (it && it.st === 'fail') { up(it); changed(); } },
      ready() { return list.length > 0 && list.every((x) => x.st === 'ok'); },
      pending() { return list.some((x) => x.st === 'up'); },
      failed() { return list.filter((x) => x.st === 'fail' || x.st === 'bad').length; },
      /** 取走传好的（发送时），没传好的留在条上 */
      take() { const out = list.filter((x) => x.st === 'ok'); for (const x of out) list.splice(list.indexOf(x), 1); changed(); return out; },
      /** 没发出去：放回条上（放在前面） */
      restore(items) { if (!items || !items.length) return; list.unshift(...items.filter((x) => !find(x.id)).slice(0, Math.max(0, max - list.length))); changed(); },
      clear() { for (const it of list.slice()) tray.remove(it.id); },
      /** 待发条：cls 是宿主的位置类（如 batr-b），glass 加玻璃材质类，wait＝「传完就发」状态 */
      html({ cls = '', glass = false, id = '', wait = Boolean(held), msg = '' } = {}) {
        const nf = tray.failed();
        if (!list.length && !list.note && !msg) return '';
        const items = list.map((it, i) => {
          const lab = L.item(i + 1, it, stateText(it));
          return `<div class="ba1 st-${it.st}" role="listitem" data-baid="${it.id}"><button type="button" class="ba1i press" data-bapv="${it.id}" aria-label="${esc(lab)}" title="${esc(it.name)}">` +
            (it.img && it.url ? `<img src="${esc(it.url)}" alt="">` : `<span class="ba1v">${it.video ? (I.video || I.file || '') : (I.file || '')}<span>${esc(it.name)}</span></span>` + (it.video && it.url ? `<video src="${esc(it.url)}#t=0.1" muted playsinline preload="metadata"></video>` : '')) +
            (it.video && it.dur ? `<i class="badur">${dur(it.dur)}</i>` : '') +
            (it.st === 'up' ? `<i class="bapr" style="--p:${it.p || 0}"></i>` : '') +
            (it.st === 'fail' ? `<i class="bafx">${I.retry || ''}</i>` : it.st === 'bad' ? `<i class="bafx bad">${I.alert || ''}</i>` : '') +
            `</button><button type="button" class="ba1x" data-bax="${it.id}" aria-label="${esc(L.rm(i + 1, it))}">${I.x || '×'}</button></div>`;
        }).join('');
        const line = msg || (wait ? L.wait : list.note || (nf ? (list.some((x) => x.st === 'fail') ? L.lineFail(nf) : L.lineBad(nf)) : ''));
        return `<div class="batr${cls ? ' ' + cls : ''}${glass ? ' glass' : ''}${wait ? ' wait' : ''}"${id ? ` id="${esc(id)}"` : ''}>` +
          (list.length ? `<div class="bas" role="list" aria-label="${esc(L.tray(list.length))}">${items}</div>` : '') +
          `<p class="bamsg${(nf || list.note) && !wait ? ' err' : ''}" role="status">${esc(line)}</p></div>`;
      },
      /** 条上的点按：去掉、重传、看大图。处理了回 true（宿主据此吃掉这次点按） */
      click(e) {
        const b = e && e.target && e.target.closest && e.target.closest('[data-bax],[data-bapv]');
        if (!b) return false;
        const id = b.dataset.bax || b.dataset.bapv, it = find(id);
        if (!it) return false;
        if (b.dataset.bax) { tray.remove(id); return true; }
        if (it.st === 'fail') { tray.retry(id); return true; }
        if (it.st === 'bad') { tray.note(why(it)); return true; }
        if (it.st === 'ok' && o.preview && (it.img || it.video)) { const L2 = list.filter((x) => x.img || x.video); o.preview(L2, L2.indexOf(it)); return true; }
        return true;
      },
    };
    return tray;
  }

  // 选：照片（accept image/*）、拍照（capture environment）、文件（不限）。同一种用同一个隐藏的 input；open 让宿主接管弹出（如 iOS 键盘收起后再弹）
  const inputs = {};
  function pick({ accept = '', capture = '', multiple = true } = {}, onFiles, open) {
    const key = [accept, capture, multiple ? 1 : 0].join('|');
    let i = inputs[key];
    if (!i) {
      i = inputs[key] = document.createElement('input');
      i.type = 'file'; i.hidden = true; i.tabIndex = -1; i.setAttribute('aria-hidden', 'true');
      if (accept) i.accept = accept;
      if (capture) i.setAttribute('capture', capture);
      i.multiple = Boolean(multiple) && !capture;
      document.body.appendChild(i);
      i.addEventListener('change', () => { const f = [].slice.call(i.files || []); i.value = ''; if (f.length && i._on) i._on(f); });
    }
    i._on = onFiles;
    if (typeof open === 'function') open(i); else i.click();
    return i;
  }
  function filesOf(dt) {
    if (!dt) return [];
    const F = [].slice.call(dt.files || []);
    if (!F.length && dt.items) [].forEach.call(dt.items, (x) => { if (x.kind === 'file') { const f = x.getAsFile(); if (f) F.push(f); } });
    return F;
  }
  function hasFiles(dt, accept) {
    if (!dt || [].indexOf.call(dt.types || [], 'Files') < 0) return false;
    if (!accept || !dt.items || !dt.items.length) return true;
    for (let i = 0; i < dt.items.length; i++) { const x = dt.items[i]; if (x.kind === 'file' && (!x.type || accept(x))) return true; }
    return false;
  }
  // 卡片草稿：每个 key（一张卡、一个窗口、一个会话）各一份待发条，切走再回来还在
  function drafts(opts = {}) {
    const T = new Map();
    const optsFor = (key) => ({ ...(typeof opts === 'function' ? opts(key) : opts), key });
    return {
      get(key) { let t = T.get(key); if (!t) { t = create(optsFor(key)); T.set(key, t); } return t; },
      has(key) { const t = T.get(key); return Boolean(t && (t.list.length || t.held)); },
      find(id) { for (const t of T.values()) { const item = t.find(id); if (item) return { tray: t, item }; } return null; },
      keys() { return [...T.keys()].filter((k) => T.get(k).list.length); },
      drop(key) { const t = T.get(key); if (t) { t.unhold(); t.clear(); T.delete(key); } },
    };
  }

  // 分块续传：把 start／chunk／finish 三步包成 create({upload}) 要的 upload(file, onProgress) → {p, abort}
  function chunked({ start, chunk, finish, parallel = 3, tries = 3, delay = 800 } = {}) {
    return function upload(file, onProgress) {
      let stop = false;
      const aborts = new Set();
      const abort = () => { stop = true; for (const a of aborts) { try { a(); } catch (_) { /* 已经停了 */ } } aborts.clear(); };
      const p = Promise.resolve(start(file)).then((u) => new Promise((res, rej) => {
        if (!u || !u.id) { rej({ code: 'bad_request', message: 'no upload id' }); return; }
        const cs = u.chunkSize, n = u.totalChunks || Math.max(1, Math.ceil(file.size / cs));
        const size = (i) => (i < n - 1 ? cs : file.size - cs * (n - 1));
        const have = new Set(u.received || []);
        const act = {};
        let doneBytes = 0; for (const i of have) doneBytes += size(i);
        let next = 0, run = 0, failed = null;
        const prog = () => { let b = doneBytes; for (const k in act) b += act[k]; onProgress && onProgress(Math.min(1, b / Math.max(1, file.size))); };
        prog();
        const fin = () => { if (stop) return; Promise.resolve(finish(u.id)).then((r) => res(Object.assign({ uploadId: u.id, resumedFrom: u.received ? u.received.length : 0 }, r || {})), rej); };
        const send = (i, left) => {
          run++;
          let R;
          try { R = chunk(u.id, i, file.slice(i * cs, i * cs + size(i)), (f) => { if (!stop) { act[i] = f * size(i); prog(); } }); } catch (e) { R = { p: Promise.reject(e), abort() {} }; }
          if (R.abort) aborts.add(R.abort);
          Promise.resolve(R.p).then(() => {
            aborts.delete(R.abort); run--; delete act[i]; have.add(i); doneBytes += size(i); prog(); pump();
          }, (e) => {
            aborts.delete(R.abort); delete act[i];
            if (stop) { run--; rej({ code: 'aborted' }); return; }
            if (left > 1 && !(e && (e.status === 413 || e.status === 404 || e.code === 'aborted'))) { setTimeout(() => { run--; if (stop) rej({ code: 'aborted' }); else send(i, left - 1); }, delay); return; }   // 等着重试的块仍算在传，免得提前收尾
            run--;
            failed = failed || e || { code: 'network' }; if (!run) rej(failed);   // 其余在传的传完再报，下次点重传从断处接着传
          });
        };
        const pump = () => {
          if (stop) return;
          if (failed) { if (!run) rej(failed); return; }
          while (run < parallel && next < n) { if (have.has(next)) { next++; continue; } send(next++, tries); }
          if (!run && next >= n) fin();
        };
        pump();
      }));
      return { p, abort };
    };
  }

  return { create, pick, filesOf, hasFiles, drafts, chunked, DEFAULT_LABELS, VERSION };
})();
