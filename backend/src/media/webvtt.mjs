// T-387：Emby 把 SRT 转成 WebVTT 时，只剩 HTML 标签的行（如单独一行 <font color="#4096d1">）会变成空行，
// 空行把一条字幕从中间截断：后半段成了没有时间轴的「孤块」。网页的 <track> 容忍这个，但外壳播放器 mpv（ffmpeg 的 WebVTT 解析）
// 一读到孤块就停，整份字幕 0 条。这里在给播放器之前把孤块并回上一条字幕，并丢掉没有任何文字的字幕，保证每个块都是「时间轴＋至少一行字」。
// 不改时间轴、不改文字内容，只改块的切分。

const TIMING = /^(?:\d{1,}:)?\d{1,2}:\d{2}\.\d{3}\s+-->\s+(?:\d{1,}:)?\d{1,2}:\d{2}\.\d{3}/;
const HEADER_BLOCK = /^(NOTE|STYLE|REGION)(?:[ \t]|$)/;

export function cleanWebVtt(input) {
  const text = String(input).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = text.split(/\n{2,}/).map((b) => b.replace(/^\n+|\n+$/g, '')).filter((b) => b !== '');
  if (!blocks.length || !/^WEBVTT(?:[ \t]|$)/.test(blocks[0])) return text;   // 不是 WebVTT：原样交出，不猜
  const out = [blocks[0]];
  let cue = null;   // 正在拼的字幕：{ lines: [时间轴行（可能前面带 cue id）, 文字行…], hasText }
  const flush = () => { if (cue?.hasText) out.push(cue.lines.join('\n')); cue = null; };
  for (const block of blocks.slice(1)) {
    const lines = block.split('\n');
    const at = lines.findIndex((l) => TIMING.test(l));
    if (at >= 0 && at <= 1) {
      flush();
      const body = lines.slice(at + 1).filter((l) => l.trim() !== '');
      cue = { lines: [...lines.slice(0, at + 1), ...body], hasText: body.length > 0 };
    } else if (HEADER_BLOCK.test(block)) {
      flush();
      out.push(block);
    } else if (!cue) {
      continue;   // 第一条时间轴之前的孤块：丢掉（ffmpeg 读到会停）
    } else {
      // 孤块：并回上一条字幕的文字
      const body = lines.filter((l) => l.trim() !== '');
      cue.lines.push(...body);
      if (body.length) cue.hasText = true;
    }
  }
  flush();
  return `${out.join('\n\n')}\n`;
}
