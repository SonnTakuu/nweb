import Foundation

/// Small shell-side additions for the FI5 backup page.
///
/// The web channel already owns the backup status page and its glass language.
/// This injection only adds the native-only settings that are not available in
/// older channels yet; it reuses FI5's `sxg` / `grp` / `li` / `sw` components.
/// WebViewController should register `BackupSettingsPage.script` at
/// `.atDocumentEnd`, next to UploadReminderSettingsPage.
enum BackupSettingsPage {
    static let script = #"""
    (() => {
      if (window.__nwebBackupSettingsPage) return;
      window.__nwebBackupSettingsPage = true;
      const esc = value => { const node = document.createElement('span'); node.textContent = String(value ?? ''); return node.innerHTML.replace(/"/g, '&quot;'); };
      const hasNative = () => !!(window.NWEB_NATIVE_CALL && window.NWEB_NATIVE?.caps?.backup);
      const lang = () => String(document.documentElement.lang || navigator.language || '').toLowerCase();
      const zh = () => lang().startsWith('zh');
      const ja = () => lang().startsWith('ja');
      const text = (key, value) => {
        const copy = {
          delay: zh() ? '拍摄后多久再同步' : ja() ? '撮影後のアルバム同期開始' : 'Album sync delay after capture',
          delayNote: zh() ? '只影响自动发现；手动点「现在同步」会立即上传。' : ja() ? '自動検出だけに適用。手動アルバム同期はすぐに開始します。' : 'Only automatic discovery is delayed; manual album sync starts now.',
          now: zh() ? '立即' : ja() ? 'すぐ' : 'Now',
          minutes: zh() ? `${value} 分钟` : ja() ? `${value} 分` : `${value} min`,
          hour: zh() ? '1 小时' : ja() ? '1 時間' : '1 hour',
          albumSync: zh() ? '同步同名服务器相册' : ja() ? '同名のサーバーアルバムに同期' : 'Sync same-name server albums',
          enable: zh() ? '开启' : ja() ? '有効にする' : 'Enable',
          albumNote: zh() ? '默认关闭，只加不删；请选择要同步的本机相册。' : ja() ? '初期状態はオフ。追加のみで、削除はしません。' : 'Off by default. Add-only; nothing is removed.',
          albumPick: zh() ? '同步哪些本机相册' : ja() ? '同期する本機アルバム' : 'Local albums to sync',
          reorganize: zh() ? '重新整理历史照片进相册' : ja() ? '過去の写真をアルバムに整理' : 'Reorganize existing photos into albums',
          reorganizing: zh() ? '正在重新整理…' : ja() ? '整理中…' : 'Reorganizing…',
          reorganized: zh() ? '历史相册已重新整理' : ja() ? '過去のアルバムを整理しました' : 'Existing albums reorganized',
          settings: zh() ? '相册同步' : ja() ? 'アルバム同期' : 'Album sync',
          settingsNote: zh() ? '同步设置、拍摄延迟和手机相册同步' : ja() ? '同期設定、撮影後の待機、端末アルバムの同期' : 'Sync settings, capture delay, and phone album sync',
          failed: zh() ? '重新整理失败' : ja() ? '整理に失敗しました' : 'Reorganization failed'
        };
        return copy[key] || key;
      };
      const delayOptions = () => [
        [0, text('now')], [300, text('minutes', 5)], [900, text('minutes', 15)],
        [1800, text('minutes', 30)], [3600, text('hour')]
      ];
      const syncSettings = () => ((window.BK?.status?.settings || {}).albumSync || {enabled: false, include: []});
      const addExtras = () => {
        const host = document.querySelector('[data-phxpg="backup"] #phxpb .b62body');
        if (!host || !window.BK?.status || !hasNative()) return;
        const old = host.querySelector('[data-nweb-backup-settings]');
        if (old) old.remove();
        const settings = window.BK.status.settings || {};
        const sync = syncSettings();
        const selected = Array.isArray(sync.include) ? sync.include : [];
        const albums = (window.BK.albums || []).filter(a => a && (a.kind === 'user' || a.kind === 'shared'));
        const delay = Number(settings.delaySeconds || 0);
        const delayChoices = delayOptions().map(([seconds, label]) =>
          `<option value="${seconds}"${delay === seconds ? ' selected' : ''}>${esc(label)}</option>`).join('');
        const albumRows = albums.length ? albums.map(a => {
          const on = selected.indexOf(a.id) >= 0;
          const disabled = !sync.enabled;
          return `<div class="li"><span class="sxt">${esc(a.title || '')}<small>${Number(a.count || 0).toLocaleString()}</small></span><button class="sw" role="switch" data-nweb-bk-album="${esc(a.id)}" aria-checked="${on}"${disabled ? ' disabled' : ''}></button></div>`;
        }).join('') : `<div class="li"><span class="sxt">${esc(zh() ? '没有可选的本机相册' : ja() ? '選択できるアルバムはありません' : 'No local albums available')}</span></div>`;
        const html = `<div class="b62extra" data-nweb-backup-settings>
          <div class="sxg"><div class="grp"><label class="li phf"><span class="sxt">${esc(text('delay'))}</span><span class="phfv"><select data-nweb-bk-delay aria-label="${esc(text('delay'))}">${delayChoices}</select></span></label></div><p class="gn">${esc(text('delayNote'))}</p></div>
          <div class="sxg"><div class="grp"><div class="li"><span class="sxt">${esc(text('albumSync'))}</span><button class="sw" role="switch" data-nweb-bk-sync aria-checked="${!!sync.enabled}"></button></div></div><p class="gn">${esc(text('albumNote'))}</p></div>
          ${sync.enabled ? `<div class="sxg"><div class="gt">${esc(text('albumPick'))}</div><div class="grp">${albumRows}</div></div>` : ''}
          <div class="sxg"><div class="grp"><button type="button" class="li press" data-nweb-bk-reorganize${!sync.enabled || selected.length === 0 ? ' disabled' : ''}><span class="sxt">${esc(text('reorganize'))}</span></button></div></div>
        </div>`;
        host.insertAdjacentHTML('beforeend', html);
      };
      if (typeof window.bkPaint === 'function') {
        const originalPaint = window.bkPaint;
        window.bkPaint = function () {
          const result = originalPaint.apply(this, arguments);
          addExtras();
          return result;
        };
      }
      const configure = payload => {
        if (typeof window.bkAct === 'function') return window.bkAct('backup.configure', payload);
        return window.NWEB_NATIVE_CALL('backup.configure', payload).then(() => window.NWEB_NATIVE_CALL('backup.status'));
      };
      document.addEventListener('click', event => {
        const button = event.target.closest && event.target.closest('[data-nweb-bk-sync],[data-nweb-bk-album],[data-nweb-bk-reorganize]');
        if (!button || !hasNative()) return;
        event.preventDefault();
        if (button.dataset.nwebBkSync !== undefined) {
          const on = button.getAttribute('aria-checked') !== 'true';
          configure({albumSync: {enabled: on, include: syncSettings().include || []}});
          return;
        }
        if (button.dataset.nwebBkAlbum !== undefined) {
          const sync = syncSettings();
          if (!sync.enabled) return;
          const ids = (sync.include || []).slice();
          const index = ids.indexOf(button.dataset.nwebBkAlbum);
          if (button.getAttribute('aria-checked') === 'true') { if (index >= 0) ids.splice(index, 1); }
          else if (index < 0) ids.push(button.dataset.nwebBkAlbum);
          configure({albumSync: {enabled: true, include: ids}});
          return;
        }
        const old = button.textContent;
        button.disabled = true;
        const title = button.querySelector('.sxt');
        if (title) title.textContent = text('reorganizing');
        window.NWEB_NATIVE_CALL('backup.albums.reorganize', {}).then(result => {
          if (result && result.ok === false) throw new Error(result.error || 'reorganize_failed');
          if (typeof window.toast === 'function') window.toast(text('reorganized'));
        }).catch(() => { if (typeof window.toast === 'function') window.toast(text('failed')); }).finally(() => {
          button.disabled = false;
          if (title) title.textContent = old;
          if (typeof window.bkRead === 'function') window.bkRead().catch(() => {});
        });
      }, true);
      document.addEventListener('change', event => {
        const select = event.target.closest && event.target.closest('[data-nweb-bk-delay]');
        if (!select || !hasNative()) return;
        configure({delaySeconds: Number(select.value)});
      }, true);
      const originalDraw = typeof window.sxdraw === 'function' ? window.sxdraw : null;
      const addSettingsEntry = () => {
        const list = document.querySelector('#sxlist');
        if (!list || !hasNative() || typeof window.meU !== 'function' || !window.meU() || !window.SX || (window.SX.path && window.SX.path.length)) return;
        if (list.querySelector('[data-nweb-backup-settings-entry]')) return;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'li';
        row.dataset.nwebBackupSettingsEntry = '1';
        row.innerHTML = `<span class="sxt"><b>${esc(text('settings'))}</b><small>${esc(text('settingsNote'))}</small></span>`;
        row.addEventListener('click', () => { if (typeof window.shut === 'function') window.shut(); if (typeof window.bkOpen === 'function') window.bkOpen(); });
        list.appendChild(row);
      };
      if (originalDraw) {
        window.sxdraw = function () { const result = originalDraw.apply(this, arguments); addSettingsEntry(); return result; };
      }
      addExtras();
      addSettingsEntry();
      window.addEventListener('nwebnativechange', addSettingsEntry);
    })();
    """#

    /// 逐张失败：失败列表里每一行加「重试」、把错误码换成人话、有失败时自动展开列表（网页本身的列表要点「失败」数字才出、只有整批重试）。
    /// 与上面一样只用网页已有的全局（BK、bkPaint、bkFailures、bkRead）和原生桥，不改网页模板。
    static let failureScript = #"""
    (() => {
      if (window.__nwebBackupFailures) return;
      window.__nwebBackupFailures = true;
      const hasNative = () => !!(window.NWEB_NATIVE_CALL && window.NWEB_NATIVE?.caps?.backup);
      const lang = () => String(document.documentElement.lang || navigator.language || '').toLowerCase();
      const zh = () => lang().startsWith('zh');
      const ja = () => lang().startsWith('ja');
      const pick = (c, j, e) => zh() ? c : ja() ? j : e;
      const esc = value => String(value ?? '').replace(/[&<>"]/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[ch]));
      const reason = code => {
        const c = String(code || '');
        if (c === 'read_failed') return pick('取不到原件（可能还在 iCloud 里没下载，或照片已被删除）', '元のファイルを読み込めません（iCloud 上にある、または削除された可能性）', 'Original unavailable (may still be in iCloud, or deleted)');
        if (c === 'export_failed') return pick('导出原件失败', '元のファイルの書き出しに失敗', 'Could not export the original');
        if (c === 'too_large') return pick('文件太大，服务器不收', 'ファイルが大きすぎてサーバーが受け付けません', 'File too large for the server');
        if (c === 'unsupported_format') return pick('服务器不支持这种格式', 'サーバーが対応していない形式です', 'Format not supported by the server');
        if (c === 'quota_exceeded') return pick('服务器空间已满', 'サーバーの容量がいっぱいです', 'Server storage is full');
        if (c === 'offset_mismatch' || c === 'manifest_conflict' || c === 'invalid_manifest' || c === 'duplicate_role_conflict' || c === 'phone_metadata_required')
          return pick('服务器校验没通过', 'サーバーの検証に失敗しました', 'Server verification failed');
        if (/^http_\d+$/.test(c)) return pick(`服务器拒绝了这张（${c.slice(5)}）`, `サーバーに拒否されました（${c.slice(5)}）`, `Rejected by the server (${c.slice(5)})`);
        return null;
      };
      const label = () => pick('重试', '再試行', 'Retry');
      const style = document.createElement('style');
      style.textContent = '.b6retry{flex-shrink:0;border:0;background:none;color:var(--accent);font:inherit;padding:6px 0 6px 12px;cursor:pointer}.b6retry:disabled{opacity:.4}';
      document.head.appendChild(style);
      const decorate = () => {
        const bk = window.BK;
        const host = document.querySelector('[data-phxpg="backup"] #phxpb .b62body');
        if (!host || !bk || !bk.showFailures || !Array.isArray(bk.failures) || !bk.failures.length) return;
        const rows = [...host.querySelectorAll('.sxg')].map(g => [...g.querySelectorAll('.grp > .li')])
          .find(r => r.length === bk.failures.length && r[0].querySelector('.sxt') && r[0].querySelector('.sxt').textContent.startsWith(String(bk.failures[0].name || '')));
        if (!rows) return;
        rows.forEach((row, i) => {
          const item = bk.failures[i];
          if (!item || row.querySelector('[data-nweb-bk-retry]')) return;
          const small = row.querySelector('small');
          const text = reason(item.error);
          if (small && text) small.textContent = text;
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'b6retry';
          button.dataset.nwebBkRetry = item.localId;
          button.textContent = label();
          row.appendChild(button);
        });
      };
      if (typeof window.bkPaint === 'function') {
        const originalPaint = window.bkPaint;
        window.bkPaint = function () {
          const bk = window.BK;
          // Open the failure list once per visit when something failed, so the user does not have to find the count button.
          if (bk && bk.status && bk.status.counts && bk.status.counts.failed > 0 && !bk.b6failOpened) {
            bk.b6failOpened = true;
            bk.showFailures = true;
            if (typeof window.bkFailures === 'function') setTimeout(() => window.bkFailures(false), 0);
          }
          if (bk && bk.status && bk.status.counts && !bk.status.counts.failed) bk.b6failOpened = false;
          const result = originalPaint.apply(this, arguments);
          decorate();
          return result;
        };
      }
      document.addEventListener('click', event => {
        const button = event.target.closest && event.target.closest('[data-nweb-bk-retry]');
        if (!button || !hasNative()) return;
        event.preventDefault();
        event.stopPropagation();
        button.disabled = true;
        window.NWEB_NATIVE_CALL('backup.retry', {ids: [button.dataset.nwebBkRetry]}).then(() =>
          Promise.all([typeof window.bkRead === 'function' ? window.bkRead() : null, window.BK && window.BK.showFailures && typeof window.bkFailures === 'function' ? window.bkFailures(false) : null])
        ).catch(() => {}).finally(() => { button.disabled = false; });
      }, true);
    })();
    """#

    /// 释放本地空间（Immich 对照表 10.14；名称、照片页标题菜单入口和完成说明按 docs/34 §1、§6.4-5）：按日期、保留收藏、保留相册，先给出「将释放 N 张」的确认框，再走系统确认删除。
    /// 只用网页已有的全局（BK、bkPaint、ov）、`phoneSync.release.*` 原生桥和备份页的 FI5 组件，不改网页模板。
    /// 删的只是原生核对过「服务器按内容核到」的照片（桥里已有，这里不另判断）；执行时传预览里的那批 localIds，确认框张数＝实际要删的张数。
    static let freeUpScript = #"""
    (() => {
      if (window.__nwebFreeUpSpace) return;
      window.__nwebFreeUpSpace = true;
      const hasFree = () => !!(window.NWEB_NATIVE_CALL && window.NWEB_NATIVE?.caps?.backup && window.NWEB_NATIVE?.caps?.phoneSync?.freeUpSpace);
      const lang = () => String(document.documentElement.lang || navigator.language || '').toLowerCase();
      const pick = (c, j, e) => lang().startsWith('zh') ? c : lang().startsWith('ja') ? j : e;
      const esc = v => String(v ?? '').replace(/[&<>"]/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[ch]));
      const key = 'nweb-free-up';
      const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const saved = (() => { try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch (e) { return {}; } })();
      const FR = {
        date: typeof saved.date === 'string' ? saved.date : ymd(new Date(Date.now() - 30 * 86400000)),
        keepFav: saved.keepFav !== false,
        albums: Array.isArray(saved.albums) ? saved.albums : [],
        busy: false
      };
      const persist = () => { try { localStorage.setItem(key, JSON.stringify({date: FR.date, keepFav: FR.keepFav, albums: FR.albums})); } catch (e) {} };
      const T = () => ({
        title: pick('释放本地空间', '空き容量を増やす', 'Free Up Space'),
        menu: pick('释放本地空间', 'iPhoneの空き容量を増やす', 'Free Up Space on This Phone'),
        note: pick('只释放已安全同步到服务器的照片；删除时系统还会再确认一次。', 'サーバーに安全に同期済みの写真だけが対象です。削除時にシステムが再確認します。', 'Only photos safely synced to the server. The system asks again before deleting.'),
        before: pick('只释放早于', '次の日より前だけ', 'Only older than'),
        beforeNote: pick('不含所选这一天；清空日期 = 不限日期。', '選んだ日は含みません。空欄＝日付の制限なし。', 'The chosen day is not included. Clear it for no date limit.'),
        keepFav: pick('保留收藏', 'お気に入りを残す', 'Keep favorites'),
        keepAlbums: pick('保留这些相册里的照片', '残すアルバム', 'Keep photos in these albums'),
        go: pick('查看将释放的照片…', '解放される写真を確認…', 'Review photos to free up…'),
        checking: pick('正在核对…', '確認中…', 'Checking…'),
        none: pick('没有符合条件、且已安全同步的照片。', '条件に合う、同期済みの写真はありません。', 'No synced photos match these options.'),
        cancel: pick('取消', 'キャンセル', 'Cancel'),
        ok: pick('好', 'OK', 'OK'),
        free: pick('释放', '解放する', 'Free up'),
        done: n => pick(`已释放 ${n} 张`, `${n} 枚を解放しました`, `Freed ${n} photos`),
        doneNote: pick('已移到「照片」的「最近删除」，系统通常保留 30 天；要马上腾出空间，请到「照片 → 最近删除」里手动清空。NWEB 不会清空「最近删除」，服务器上的照片没有动。', '「写真」の「最近削除した項目」に移りました。通常 30 日間残ります。すぐに空けるには「写真 → 最近削除した項目」で手動で削除してください。NWEB は「最近削除した項目」を空にしません。サーバー上の写真はそのままです。', 'They are now in Recently Deleted in Photos, which usually keeps them for 30 days. To free the space now, empty Photos → Recently Deleted yourself. NWEB never empties Recently Deleted, and the server album sync is untouched.'),
        cancelled: pick('没有删除任何照片', '何も削除しませんでした', 'Nothing was deleted'),
        failed: pick('释放没有完成，请稍后再试', '解放できませんでした。しばらくしてからもう一度お試しください', 'Could not free up space. Try again later.')
      });
      const err = e => {
        const c = String((e && (e.message || e.code)) || e || '');
        if (c === 'permission_required') return pick('需要「完整照片」权限才能释放（设置 > 照片）。', 'フルアクセスの写真権限が必要です。', 'Full photo access is required.');
        if (c === 'baseline_required') return pick('跟随手机相册还在建立清单，稍后再试。', '写真の同期準備中です。後でもう一度お試しください。', 'Photo sync is still preparing. Try again shortly.');
        if (c === 'not_logged_in') return pick('请先登录。', 'ログインしてください。', 'Please sign in first.');
        return T().failed;
      };
      const size = b => b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`;
      const toast = m => { if (typeof window.toast === 'function') window.toast(m); };
      const isoStart = d => { const p = d.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]).toISOString().replace(/\.\d{3}Z$/, 'Z'); };
      const params = () => {
        const p = {keepFavorites: FR.keepFav, keepAlbums: FR.albums};
        if (FR.date && /^\d{4}-\d{2}-\d{2}$/.test(FR.date)) { p.scope = 'before'; p.before = isoStart(FR.date); } else p.scope = 'all';
        return p;
      };
      const albumList = () => (window.BK?.albums || []).filter(a => a && a.id && a.id !== 'all');
      const section = () => {
        const host = document.querySelector('[data-phxpg="backup"] #phxpb .b62body');
        if (!host || !window.BK?.status || !hasFree()) return;
        const old = host.querySelector('[data-nweb-freeup]');
        if (old) old.remove();
        const rows = albumList().map(a => `<div class="li"><span class="sxt">${esc(a.title || '')}<small>${Number(a.count || 0).toLocaleString()}</small></span><button class="sw" role="switch" data-nweb-fr="album" data-id="${esc(a.id)}" aria-checked="${FR.albums.indexOf(a.id) >= 0}"></button></div>`).join('');
        host.insertAdjacentHTML('beforeend', `<div class="b62extra" data-nweb-freeup>
          <div class="sxg"><div class="gt">${esc(T().title)}</div><div class="grp">
            <label class="li phf"><span class="sxt">${esc(T().before)}</span><span class="phfv"><input type="date" data-nweb-fr="date" value="${esc(FR.date)}" aria-label="${esc(T().before)}"></span></label>
            <div class="li"><span class="sxt">${esc(T().keepFav)}</span><button class="sw" role="switch" data-nweb-fr="fav" aria-checked="${FR.keepFav}"></button></div>
          </div><p class="gn">${esc(T().beforeNote)} ${esc(T().note)}</p></div>
          ${rows ? `<div class="sxg"><div class="gt">${esc(T().keepAlbums)}</div><div class="grp">${rows}</div></div>` : ''}
          <div class="sxg"><div class="grp"><button type="button" class="li press" data-nweb-fr="go"${FR.busy ? ' disabled' : ''}><span class="sxt">${esc(FR.busy ? T().checking : T().go)}</span></button></div></div>
        </div>`);
      };
      const ask = (title, text, yes) => new Promise(resolve => {
        const ov = document.getElementById('ov') || document.body;
        const d = document.createElement('div');
        d.className = 'sheetwrap psdlg pssys';
        d.setAttribute('data-nweb-fr-dialog', '1');
        d.innerHTML = `<div class="pssysw"><section class="pssysa" role="alertdialog" aria-modal="true"><b>${esc(title)}</b><p>${esc(text)}</p><div>${yes ? `<button type="button" data-r="0">${esc(T().cancel)}</button><button type="button" class="red" data-r="1">${esc(yes)}</button>` : `<button type="button" data-r="0">${esc(T().ok)}</button>`}</div></section></div>`;
        d.addEventListener('click', ev => { const b = ev.target.closest('button[data-r]'); if (!b) return; d.remove(); resolve(b.dataset.r === '1'); });
        ov.appendChild(d);
        const b = d.querySelector('button'); if (b) b.focus();
      });
      const uuid = () => (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
      const run = async () => {
        if (FR.busy) return;
        FR.busy = true; section();
        try {
          const pv = await window.NWEB_NATIVE_CALL('phoneSync.release.preview', params());
          FR.busy = false; section();
          const n = Number(pv.count || 0);
          // Photos the web editor manages are held back by the server (version_group_not_ready); say so instead of dropping them silently.
          const edited = Number(pv.excludedByReason?.version_group_not_ready || 0);
          const editedNote = edited ? pick(`有 ${edited} 张在网页里编辑过，暂时不能释放。`, `ウェブで編集した ${edited} 枚はまだ解放できません。`, `${edited} photos edited on the web can't be freed yet.`) : '';
          if (!n) { await ask(T().title, T().none + (pv.keptByAlbum ? pick(` 保留相册里有 ${pv.keptByAlbum} 张没动。`, ` 残すアルバムの ${pv.keptByAlbum} 枚はそのままです。`, ` ${pv.keptByAlbum} photos in kept albums were left alone.`) : '') + (editedNote ? ' ' + editedNote : ''), null); return; }
          const parts = [pick(`约可腾出 ${size(Number(pv.estimatedBytes || 0))}。`, `約 ${size(Number(pv.estimatedBytes || 0))} の空きができます。`, `About ${size(Number(pv.estimatedBytes || 0))} will be freed.`)];
          if (pv.keptByAlbum) parts.push(pick(`保留相册里的 ${pv.keptByAlbum} 张不动。`, `残すアルバムの ${pv.keptByAlbum} 枚はそのままです。`, `${pv.keptByAlbum} photos in kept albums stay.`));
          if (editedNote) parts.push(editedNote);
          if (pv.more) parts.push(pick('一次最多处理 2000 张，剩下的可以再释放一次。', '一度に最大 2000 枚です。残りはもう一度実行してください。', 'Up to 2000 photos per run; run again for the rest.'));
          if (pv.noticeRequired) parts.push(pick('如果开着 iCloud 照片，这里删除的也会从 iCloud 照片及同步设备删除，NWEB 服务器里的照片保留。', 'iCloud 写真がオンの場合、ここで削除した写真は iCloud と同期中のデバイスからも削除されます。NWEB サーバー上の写真は残ります。', 'With iCloud Photos on, deleted photos are also removed from iCloud and synced devices. The NWEB server copy stays.'));
          parts.push(pick('点「释放」后，系统还会再确认一次。', '「解放する」の後、システムがもう一度確認します。', 'The system asks once more after you tap Free up.'));
          const title = pick(`释放 ${n.toLocaleString()} 张照片？`, `${n.toLocaleString()} 枚の写真を解放しますか？`, `Free up ${n.toLocaleString()} photos?`);
          if (!await ask(title, parts.join(' '), T().free)) return;
          const r = await window.NWEB_NATIVE_CALL('phoneSync.release.execute', {actionId: uuid(), localIds: (pv.candidates || []).map(c => c.localId), noticeAcknowledged: true});
          const c = Number(r.count || 0);
          if (c > 0) await ask(T().done(c), T().doneNote, null);
          else toast(r.error === 'system_denied' || r.state === 'cancelled' ? T().cancelled : T().failed);
          window.__nwebFreeUpLast = {preview: n, deleted: c, state: r.state, keptByAlbum: Number(pv.keptByAlbum || 0)};
        } catch (e) { FR.busy = false; section(); toast(err(e)); }
        finally { FR.busy = false; if (typeof window.bkRead === 'function') window.bkRead().catch(() => {}); section(); }
      };
      // 照片页标题菜单里的「释放本地空间」：打开备份页并滚到这一组（备份页底部那组仍在原处）。
      const openFromMenu = () => {
        try { if (typeof menu === 'function') menu(false); } catch (e) {}
        if (!window.PHX || typeof PHX.open !== 'function') return;
        PHX.open('backup');
        let tries = 0;
        const seek = () => { const el = document.querySelector('[data-nweb-freeup]'); if (el) el.scrollIntoView({block: 'start'}); else if (++tries < 40) setTimeout(seek, 100); };
        seek();
      };
      const addMenuRow = () => {
        const M = document.getElementById('menu');
        let g = -1; try { g = S.g; } catch (e) {}
        if (!M || g !== 0 || !hasFree() || M.querySelector('[data-nweb-fr="menu"]') || typeof mrow !== 'function') return;
        let ic = ''; try { ic = (IC && (IC.psph || IC.upup)) || ''; } catch (e) {}
        const hr = M.querySelectorAll(':scope>hr'), last = hr[hr.length - 1];
        const h = '<hr>' + mrow('role="menuitem" data-nweb-fr="menu"', ic, esc(T().menu));
        if (last) last.insertAdjacentHTML('beforebegin', h); else M.insertAdjacentHTML('beforeend', h);
      };
      try {
        if (typeof menu === 'function') { const m0 = menu; menu = function (show) { const r = m0.apply(this, arguments); if (show) addMenuRow(); return r; }; }
      } catch (e) {}
      if (typeof window.bkPaint === 'function') {
        const original = window.bkPaint;
        window.bkPaint = function () { const r = original.apply(this, arguments); section(); return r; };
      }
      document.addEventListener('click', event => {
        const b = event.target.closest && event.target.closest('[data-nweb-fr]');
        if (!b || !hasFree()) return;
        const a = b.dataset.nwebFr;
        if (a === 'fav') { event.preventDefault(); FR.keepFav = !FR.keepFav; persist(); section(); }
        else if (a === 'album') {
          event.preventDefault();
          const i = FR.albums.indexOf(b.dataset.id);
          if (i >= 0) FR.albums.splice(i, 1); else FR.albums.push(b.dataset.id);
          persist(); section();
        } else if (a === 'go') { event.preventDefault(); run(); }
        else if (a === 'menu') { event.preventDefault(); event.stopPropagation(); openFromMenu(); }
      }, true);
      document.addEventListener('change', event => {
        const i = event.target.closest && event.target.closest('[data-nweb-fr="date"]');
        if (!i || !hasFree()) return;
        FR.date = i.value; persist();
      }, true);
      section();
      window.addEventListener('nwebnativechange', section);
    })();
    """#
}
