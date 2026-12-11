// T-475 第 2 步：MP4 里 HEVC 标成 hev1（样本里带参数集）时，苹果的系统播放器（AVPlayer）有声无画；同一份文件只把样本描述的四个字符 hev1 改成 hvc1 就能正常解码（ffmpeg -c copy -tag:v hvc1 就是这样）。
// Emby 的「只换封装」HLS 对这类文件产出的分片 AVPlayer 也不认（CoreMedia -12848），所以改成在直通流上改这四个字节：
// 找到 moov 里 stsd 第一项的类型位置（只读文件头部的几个盒头和整个 moov），之后转发 Range 时遇到这个位置就替换。不转码、不读多余的数据。
const TAGS = new Map([['hev1', 'hvc1'], ['dvhe', 'dvh1']]);
const MOOV_MAX = 32 * 1024 * 1024;

// readRange(start, length) → Promise<Buffer>（可能比 length 短，到文件尾时）。返回 { offset, from, to } 或 null。
export async function findTagOffset(readRange) {
  let pos = 0;
  for (let hop = 0; hop < 64; hop += 1) {
    const head = await readRange(pos, 16);
    if (head.length < 8) return null;
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    if (size === 1) { if (head.length < 16) return null; size = Number(head.readBigUInt64BE(8)); }
    if (type === 'moov') {
      if (size < 8 || size > MOOV_MAX) return null;
      const moov = await readRange(pos, size);
      return tagInMoov(moov, pos);
    }
    if (size < 8) return null;
    pos += size;
  }
  return null;
}

// moov 里第一个视频样本描述（stsd）的第一项：4 字节大小 + 4 字节类型。
function tagInMoov(moov, base) {
  let at = 0;
  while ((at = moov.indexOf('stsd', at, 'latin1')) >= 0) {
    // stsd 盒：大小(4) 'stsd'(4) 版本+标志(4) 项数(4) 然后是第一项：大小(4) 类型(4)；at 指向 'stsd'，所以类型在 at+16
    const typeAt = at + 16;
    if (typeAt + 4 <= moov.length && at >= 4) {
      const t = moov.toString('latin1', typeAt, typeAt + 4);
      if (TAGS.has(t)) return { offset: base + typeAt, from: t, to: TAGS.get(t) };
    }
    at += 4;
  }
  return null;
}

// 转发一段字节流（从文件的 start 位置起），把 offset 处的四个字节换成 to。
export function retagStream(body, start, tag) {
  const { offset, to } = tag;
  const bytes = Buffer.from(to, 'latin1');
  let pos = start;
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const end = pos + chunk.length;
      if (offset < end && offset + 4 > pos) {
        const out = Buffer.from(chunk);
        for (let i = 0; i < 4; i += 1) { const p = offset + i; if (p >= pos && p < end) out[p - pos] = bytes[i]; }
        controller.enqueue(new Uint8Array(out.buffer, out.byteOffset, out.length));
      } else controller.enqueue(chunk);
      pos = end;
    },
  }));
}

export const contentRangeStart = (res) => {
  const m = /^bytes (\d+)-/.exec(res.headers.get('content-range') ?? '');
  return res.status === 206 && m ? Number(m[1]) : 0;
};
