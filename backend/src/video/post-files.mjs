// An ordinary post keeps its attachment UID, including its Range URL and memo ACL.
// Only published bytes are placed in the configured Emby library.
import { closeSync, copyFileSync, constants, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { AppError } from '../errors.mjs';
import { safeFileBase } from './links.mjs';

const extensions = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/3gpp': '3gp' };

export function installPostFiles({ store, targetFor, localPath, writable, notify, log }) {
  const { attachments } = store;
  attachments.hooks.postVideoPath = key => {
    const file = store.video.files.get(key);
    return file?.kind === 'post' && file.path.startsWith(file.location.replace(/\/$/, '') + '/') ? localPath(file.path) : null;
  };
  store.memos.hooks.withPostVideos = write => {
    const placed = [];
    function place(memoId, ids) {
      if (!ids.length) return;
      const target = targetFor();
      if (!target) return;
      for (const uid of ids) {
        const row = attachments.get(uid);
        // bindInTx has checked ownership and memo membership before this callback.
        if (row?.memo_id !== memoId || !extensions[row.type] || !['LOCAL', ''].includes(row.storage_type)) continue;
        if (!writable(target.location)) throw new AppError(503, 'location_not_writable', '动态视频库当前不可写');
        const src = attachments.source(row);
        if (!src) throw new AppError(404, 'not_found', '找不到这个附件');
        const dir = posix.join(target.location, target.folder);
        const filename = safeFileBase(row.filename.replace(/\.[^.]*$/, ''), 48) + '-' + uid + '.' + extensions[row.type];
        const path = posix.join(dir, filename);
        const dest = localPath(path);
        mkdirSync(localPath(dir), { recursive: true });
        const file = { row, path, dest, libraryId: target.libraryId };
        if (src.path) {
          copyFileSync(src.path, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          placed.push(file);
        } else {
          const fd = openSync(dest, 'wx');
          placed.push(file);
          try { writeFileSync(fd, src.buffer); } finally { closeSync(fd); }
        }
        attachments.adoptPostVideo(row, target, path);
      }
    }
    let saved;
    try { saved = write(place); }
    catch (error) {
      for (const file of placed) {
        try { unlinkSync(file.dest); } catch { log('[video] 动态视频入库回滚未能移除本次写入的文件'); }
      }
      throw error;
    }
    // The DB commit now points at the new files. It is safe to release staging
    // storage and notify the native scanner. A delayed scan does not break playback.
    for (const file of placed) {
      attachments.releaseStagingFile(file.row);
      notify(file.path, file.libraryId);
    }
    return saved;
  };
}


