import Foundation

/// The shell may load an older channel page while the shared notification settings UI rolls out.
enum UploadReminderSettingsPage {
    static let script = #"""
    (() => {
      const call = window.NWEB_NATIVE_CALL;
      if (!call || !window.API?.live) return;
      if (typeof t056NotifGet === 'function' && typeof t056NotifSet === 'function') {
        // A separately staged backup shell already implements notifications.*, independent of Health v2.
        if (!t056Native()) {
          t056NotifGet = () => call('notifications.get', {}).then(value => (T056.notif = value));
          t056NotifSet = fields => call('notifications.set', fields).then(value => (T056.notif = value));
        }
        return;
      }
      if (typeof pushRows !== 'function') return;
      let saved;
      const clock = minute => String(Math.floor(minute / 60) % 24).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
      const repaint = () => { sxmk(); if (document.getElementById('sx')) sxdraw(0); };
      const save = fields => call('notifications.set', fields).then(value => { saved = value; repaint(); },
          () => { toast('开始时间须早于结束时间'); repaint(); });
      const original = pushRows;
      pushRows = function () {
        const rows = original.apply(this, arguments);
        if (!saved) return rows;
        return rows.concat([{t:'照片备份', r:[
          {k:'sw', t:'每日上传照片提醒', get:() => saved.upload, set:on => save({upload:!!on})},
          {k:'raw', h:() => '<div class="li"><label>从 <input type="time" data-nweb-reminder="startMinute" value="' +
            clock(saved.startMinute) + '"></label><label> 到 <input type="time" data-nweb-reminder="endMinute" value="' +
            clock(saved.endMinute) + '"></label></div>'}
        ], n:'结束时间选 00:00 表示当天午夜。'}]);
      };
      document.addEventListener('change', e => {
        const field = e.target.dataset?.nwebReminder;
        if (!['startMinute','endMinute'].includes(field) || !e.target.value) return;
        const [hour, minute] = e.target.value.split(':').map(Number);
        const time = hour * 60 + minute;
        save({[field]:field === 'endMinute' && time === 0 ? 1440 : time});
      });
      call('notifications.get', {}).then(value => { saved = value; repaint(); }, () => {});
    })();
    """#
}
