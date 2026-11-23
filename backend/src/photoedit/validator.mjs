// The browser renderer produces 8-bit SDR. Inspect the physical source as well as
// any Immich-edited baseline: the latter may already have lost the HDR metadata.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const PHOTO_EDIT_MAX_BYTES = 128 * 1024 * 1024;
const MAX_PIXELS = 100_000_000;
const MIME = {jpeg:'image/jpeg', png:'image/png', webp:'image/webp'};
export const PHOTO_EDIT_IMAGE_TYPES = Object.freeze(Object.values(MIME));

function inspect(meta, bytes) {
  if (meta.gainMap || meta.depth !== 'uchar' || (meta.bitsPerSample ?? 8) > 8 ||
      bytes?.includes('urn:iso:std:iso:ts:21496') || bytes?.includes('hdr-gain-map') ||
      (meta.format === 'jpeg' && bytes?.includes(Buffer.from('MPF\0')))) return 'hdr_requires_verified_renderer';
  // PNG cICP is an independent transfer function. Accept only known SDR curves.
  if (meta.format === 'png' && bytes) {
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(offset);
      if (length > bytes.length - offset - 12) return 'invalid_source';
      const kind = bytes.toString('ascii', offset + 4, offset + 8);
      if (kind === 'cICP' && (length !== 4 || ![1,13].includes(bytes[offset + 9]))) return 'hdr_requires_verified_renderer';
      offset += length + 12;
    }
  }
  if (!MIME[meta.format] || meta.hasAlpha || (meta.pages ?? 1) > 1 ||
      !['srgb','b-w'].includes(meta.space)) return 'unsupported_format';
  return null;
}

async function boundedBytes(response) {
  if (!response.ok || !response.body) return null;
  const reader = response.body.getReader(), parts = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > PHOTO_EDIT_MAX_BYTES) return null;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PHOTO_EDIT_MAX_BYTES) return null;
      parts.push(value);
    }
    return Buffer.concat(parts, size);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createPhotoEditValidators({sharp} = {}) {
  if (typeof sharp !== 'function') return null;
  const decode = input => sharp(input, {limitInputPixels: MAX_PIXELS, failOn:'warning'});

  async function inspectSource(adapter, cred, asset, edited, includeBytes) {
    const bytes = await boundedBytes(await adapter.original(cred, asset.id, edited));
    if (!bytes?.length) return {ok:false, reason:'invalid_source'};
    if (!edited && asset.checksum && createHash('sha1').update(bytes).digest('base64') !== asset.checksum)
      return {ok:false, reason:'edit_conflict'};
    try {
      const meta = await decode(bytes).metadata();
      const reason = inspect(meta, bytes);
      if (reason) return {ok:false, reason};
      const {width, height} = meta.autoOrient ?? meta;
      return {ok:true, hdr:'sdr', mime:MIME[meta.format], width, height, depth:8, ...(includeBytes ? {bytes} : {})};
    } catch { return {ok:false, reason:'invalid_source'}; }
  }

  return {
    async validateSource({asset, edits, adapter, cred, includeBytes = false}) {
      if (!PHOTO_EDIT_IMAGE_TYPES.includes(asset.originalMimeType?.toLowerCase())) return {ok:false, reason:'unsupported_format'};
      if ([asset, asset.exifInfo ?? {}].some(data => ['isHdr','isHdrImage','isHdrOriginal','hasGainMap','gainMap','hdr'].some(k => data[k] === true)))
        return {ok:false, reason:'hdr_requires_verified_renderer'};
      const edited = !!edits?.edits?.length;
      const original = await inspectSource(adapter, cred, asset, false, includeBytes && !edited);
      if (!original.ok || !edited) return original;
      return inspectSource(adapter, cred, asset, true, includeBytes);
    },
    async validateOutput({path, source, size, mime, recipe}) {
      if (source?.hdr !== 'sdr' || !PHOTO_EDIT_IMAGE_TYPES.includes(mime) || !Number.isSafeInteger(size) ||
          size < 1 || size > PHOTO_EDIT_MAX_BYTES) return {ok:false, reason:'unsupported_output'};
      try {
        const bytes = await readFile(path);
        if (bytes.length !== size || (mime === 'image/jpeg' && (bytes.at(-2) !== 255 || bytes.at(-1) !== 217)))
          return {ok:false, reason:'invalid_output'};
        const image = decode(bytes);
        const meta = await image.metadata();
        if (inspect(meta, bytes) || MIME[meta.format] !== mime) return {ok:false, reason:'invalid_output'};
        const tr = recipe?.faceTransform;
        if (tr && (tr.sourceWidth !== source.width || tr.sourceHeight !== source.height ||
            tr.targetWidth !== meta.width || tr.targetHeight !== meta.height)) return {ok:false, reason:'invalid_output'};
        // Header parsing alone accepts truncated JPEG scans. Force a full decode.
        await image.stats();
        return {ok:true, hdr:'sdr', mime, width:meta.width, height:meta.height, ...(tr ? {faceTransform:tr} : {})};
      } catch { return {ok:false, reason:'invalid_output'}; }
    },
  };
}
