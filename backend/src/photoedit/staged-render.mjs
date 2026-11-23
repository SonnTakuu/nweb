// Render from a checksum-pinned Immich original. Only the transaction's callback
// can access the private files, and the directory disappears on every exit.
import {createHash} from 'node:crypto';
import {mkdtemp, open, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MediaError} from '../media/service.mjs';
import {loadSharp} from '../imaging.mjs';
import {PHOTO_EDIT_MAX_BYTES} from './validator.mjs';
import {createMotionRenderer} from './motion.mjs';
import {createLivePortraitRenderer, renderLiveMovieFile, stampLiveStillFile} from './liveportrait.mjs';

const formats = new Map([
  ['image/jpeg','jpg'], ['image/png','png'], ['image/webp','webp'], ['image/heic','heic'],
  ['image/heif','heic'], ['video/mp4','mp4'], ['video/quicktime','mov']
]);
const motionRenderer = createMotionRenderer();
// Keep the Darwin native worker alive across requests. Its Swift executable is
// content-addressed and lazily compiled; rebuilding it for every still/Live
// operation leaks the temporary build directory and adds avoidable latency.
const darwinAppleRenderer = process.platform === 'darwin' ? createLivePortraitRenderer() : null;
const failure = (status, code, message = '无法保真完成本次编辑，原片已保留') => new MediaError(status, code, message);
const NO_FACE_MESSAGE = '这张照片里没找到足够清楚的脸，磨皮没做，原片没动';

async function downloadOriginal({asset, adapter, cred, signal}, input) {
  const response = await adapter.original(cred, asset.id, false, {signal});
  const reader = response.body?.getReader();
  if (!reader) throw failure(422, 'invalid_source');
  let file;
  try {
    if (!response.ok) throw failure(422, 'invalid_source');
    if (Number(response.headers.get('content-length')) > PHOTO_EDIT_MAX_BYTES) throw failure(413, 'edit_limit');
    file = await open(input,'wx',0o600);
    const hash = createHash('sha1');
    let size = 0;
    for (;;) {
      signal?.throwIfAborted();
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PHOTO_EDIT_MAX_BYTES) throw failure(413, 'edit_limit');
      hash.update(value);
      await file.writeFile(value);
    }
    if (!size || hash.digest('base64') !== asset.checksum) throw failure(409, 'edit_conflict');
  } finally {
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
    await file?.close();
  }
}

export async function withRenderedMedia(options, consume) {
  const {asset, adapter, cred, edits, role, kind, signal} = options;
  const renderOptions = { remote: options.renderClient, remoteConfig: options.photoEditConfig,
    env: options.renderEnv, fetchImpl: options.renderFetchImpl };
  const getNativeRenderer = () => darwinAppleRenderer ?? createLivePortraitRenderer(renderOptions);
  const supplied = options.recipe?.parameters;
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw failure(400,'bad_recipe');
  const parameters = {...supplied};
  for (const control of ['auto','exp','hi','sh','con','sat','warm','smooth','bright','vivid','brightness','black','vibrance','tint','sharp','vignette','straighten']) {
    if (parameters.off?.[control]) parameters[control] = 0;
  }
  if (parameters.off?.filter) parameters.filter = 'none';
  if (['vivid','brightness','black','vibrance','tint','sharp','vignette','straighten'].some(control => parameters[control]) ||
      (parameters.filter && parameters.filter !== 'none') || (kind === 'live' && parameters.live === false)) {
    throw failure(422,'unsupported_adjustment');
  }
  const cropped = parameters.crop?.some((value,index) => value !== [0,0,1,1][index]);
  if (!cropped && !parameters.rot && !parameters.flip && !parameters.tin && parameters.tout == null &&
      !['auto','exp','hi','sh','con','sat','warm','smooth','bright'].some(control => parameters[control])) {
    throw failure(422,'no_changes');
  }
  if (edits?.edits?.length) throw failure(422,'unsupported_edit_baseline');
  const sourceMime = asset.originalMimeType?.toLowerCase();
  const ext = formats.get(sourceMime);
  if (!ext) throw failure(422, 'unsupported_format');
  const movie = role === 'motion' || kind === 'video';
  if (movie !== sourceMime.startsWith('video/')) throw failure(422,'invalid_source');
  const dir = await mkdtemp(join(tmpdir(),'nweb-media-edit-'));
  try {
    const input = join(dir,'original.'+ext);
    await downloadOriginal({asset,adapter,cred,signal},input);
    const outExt = movie ? (kind==='live' || ext==='mov' ? 'mov' : 'mp4') : (ext==='webp' ? 'png' : ext);
    let path = join(dir,'edited.'+outExt);
    let result;
    try {
      if (movie) {
        const source = kind==='live' && await motionRenderer.probe(input,{signal});
        const nativePair = Boolean(source && (source.formatTags['com.apple.quicktime.content.identifier'] ||
          source.data.some(track => track.raw.codec_tag_string === 'mebx')));
        const liveBeauty = kind==='live' && (parameters.smooth || parameters.bright);
        if (nativePair || liveBeauty) {
          // The Apple frame pipeline currently operates on SDR buffers.
          if (source.subtitles.length || (liveBeauty && (source.hdr !== 'sdr' || source.video.bitDepth > 8))) throw failure(422,'unsupported_combination');
          const renderer = getNativeRenderer();
          if (nativePair) {
            await renderLiveMovieFile({input,output:path,recipe:parameters,assetIdentifier:options.assetIdentifier,
              renderer,motionRenderer:args=>motionRenderer.render(args),signal});
          } else {
            await renderer.renderVideo({input,output:path,recipe:parameters,signal});
          }
        } else {
          await motionRenderer.render({input,output:path,recipe:parameters,signal});
        }
        const probe = await motionRenderer.probe(path,{signal});
        if (source && (source.audio.length !== probe.audio.length || source.hdr !== probe.hdr)) throw failure(422,'invalid_output');
        if (source && source.hdr !== 'sdr') {
          const colourKeys=['bitDepth','colorTransfer','colorPrimaries','colorSpace','colorRange'];
          if (colourKeys.some(key => source.video[key] !== probe.video[key]) ||
              ['masteringDisplay','contentLightLevel'].some(key => JSON.stringify(source.hdrMetadata?.[key]) !== JSON.stringify(probe.hdrMetadata?.[key]))) {
            throw failure(422,'hdr_metadata_unconfirmed');
          }
        }
        result = {width:probe.video.displayWidth, height:probe.video.displayHeight, hdr:probe.hdr==='sdr'?'sdr':'hdr',
          duration:probe.durationSec, mime:outExt==='mov'?'video/quicktime':'video/mp4',appleLive:nativePair};
      } else {
        const jpeg = ext==='jpg' && await readFile(input);
        const gainMap = jpeg && await import('./gainmap.mjs');
        const gain = gainMap && await gainMap.inspectGainMap(jpeg,{sharp:await loadSharp()});
        const hdrDeclared = [asset, asset.exifInfo].some(meta => meta &&
          ['isHdr','isHdrOriginal','isHdrImage','hasGainMap','gainMap','hdr'].some(key => meta[key] === true));
        const hasAuxiliary = jpeg && (jpeg.includes('MPF\0') || jpeg.includes('hdr-gain-map') || jpeg.includes('urn:iso:std:iso:ts:21496'));
        const nativeToneOrMask = parameters.hi || parameters.sh || parameters.smooth || parameters.bright;
        if (gain?.ok && !nativeToneOrMask) {
          result = await gainMap.renderGainMapFile({input,output:path,recipe:parameters,signal});
        } else {
          const {renderStillReport} = await import('./still.mjs');
          const {crop,rot,flip} = parameters;
          const {report} = await renderStillReport({input,output:path,recipe:{parameters,geometry:{crop,rot,flip}},signal,
            ...renderOptions});
          const mime = report.mime ?? {'public.jpeg':'image/jpeg','public.heic':'image/heic','public.heif':'image/heif','public.png':'image/png'}[report.format];
          if (!mime) throw failure(422,'unsupported_output');
          result = {width:report.width,height:report.height,hdr:report.hasHDRGainMap||report.hasISOGainMap?'hdr':'sdr',mime};
        }
        if ((hdrDeclared || hasAuxiliary || gain?.ok) && result.hdr !== 'hdr') throw failure(422,'hdr_requires_verified_renderer');
        if (kind==='live' && options.appleLive) {
          const stamped = join(dir,'live.'+outExt);
          await stampLiveStillFile({input:path,output:stamped,assetIdentifier:options.assetIdentifier,renderer:getNativeRenderer(),signal});
          path = stamped;
        }
      }
    } catch (cause) {
      if (cause instanceof MediaError) throw cause;
      if (signal?.aborted) throw failure(409,'upload_cancelled');
      // 磨皮/提亮找不到可靠的脸：本机和 Mac 服务的静态图都回 render_failed + skin_face_detection_unavailable，统一成可读原因。
      const noFace = cause.code === 'portrait_mask_unavailable' || /skin_face_detection_unavailable/.test(String(cause.message ?? ''));
      const code = noFace ? 'portrait_mask_unavailable'
        : typeof cause.code==='string' && /^[a-z_]{3,64}$/.test(cause.code) ? cause.code : 'unsupported_output';
      const message = noFace ? NO_FACE_MESSAGE : code === 'mac_renderer_unavailable' && typeof cause.message === 'string' && cause.message
        ? cause.message : undefined;
      throw failure(422,code,message);
    }
    const size = (await stat(path)).size;
    if (!size || size > PHOTO_EDIT_MAX_BYTES) throw failure(413,'edit_limit');
    if (!(result.width > 0 && result.height > 0)) throw failure(422,'invalid_output');
    const filename = (asset.originalFileName ?? 'photo').replace(/\.[^.]*$/,'').replace(/[/\\\x00-\x1f]/g,'_').slice(0,150)+'-edit.'+outExt;
    return await consume({...result,ok:true,filename,path,size});
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}


