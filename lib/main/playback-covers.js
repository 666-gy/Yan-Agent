'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fileURLToPath } = require('node:url');

// Actual browser frames only. Never transfer cookies, URL tokens, or a frame
// from another session, revision, or file to the message renderer.
const frames = new Map();
const MAX_FRAME = 384 * 1024;
// Identical bytes render identically, so a cover is keyed by file content
  // only. That keeps it valid across restarts and across chats.
const key = (workspace, entry, revision) => JSON.stringify([path.resolve(workspace, entry), revision]);
const fileOf = id => createHash('sha256').update(id).digest('hex') + '.jpg';
let directory = '';

function configure(dir) {
  directory = typeof dir === 'string' && dir ? path.join(dir, 'playback-covers') : '';
  if (directory) fs.mkdirSync(directory, { recursive: true });
}

function remember(id, jpeg) {
  if (!jpeg || !jpeg.length || jpeg.length > MAX_FRAME) return '';
  if (!directory) return '';
  const file = path.join(directory, fileOf(id));
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, jpeg, { flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    if (!fs.existsSync(file)) return '';
  }
  const url = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  frames.delete(id); frames.set(id, url);
  if (frames.size > 64) frames.delete(frames.keys().next().value);
  return url;
}

function get(id) {
  const cached = frames.get(id);
  if (cached) return cached;
  if (!directory) return '';
  try {
    const jpeg = fs.readFileSync(path.join(directory, fileOf(id)));
    if (!jpeg.length || jpeg.length > MAX_FRAME) return '';
    const url = 'data:image/jpeg;base64,' + jpeg.toString('base64');
    frames.delete(id); frames.set(id, url);
    return url;
  } catch { return ''; }
}

function put(id, image) {
  if (!image || image.isEmpty()) return;
  const { width, height } = image.getSize();
  if (width < 2 || height < 2) return;
  // Keep enough source pixels for the 640 CSS-pixel card at 2x DPI. A tall
  // sidebar must not be reduced to a tiny thumbnail by a 720px height cap.
  const scale = Math.min(1, 1280 / width, 2560 / height);
  const resized = image.resize({width:Math.max(1, Math.round(width*scale)), height:Math.max(1, Math.round(height*scale)),quality:'best'});
  // A transparent guest paints over white in the viewer. JPEG otherwise turns
  // that backing black and hides black text. NativeImage uses premultiplied BGRA.
  const pixels = resized.toBitmap();
  for (let i=0; i<pixels.length; i+=4) {
    const white = 255-pixels[i+3];
    if (white) { for (let c=0;c<3;c++) pixels[i+c]=Math.min(255,pixels[i+c]+white); pixels[i+3]=255; }
  }
  const opaque = require('electron').nativeImage.createFromBitmap(pixels,resized.getSize());
  // Stay inside the cap by lowering quality, never by dropping the cover.
  let jpeg = Buffer.alloc(0);
  for (const quality of [88,78,68,58,48]) {
    jpeg = opaque.toJPEG(quality);
    if (jpeg.length && jpeg.length <= MAX_FRAME) break;
  }
  remember(id, jpeg);
}

async function fromAcceptance(result, params) {
  if (!result?.ok || !result.image?.data || result.image.data.length > 12_000_000 || !params.yan_session_id || !params.yan_workspace) return;
  const url = new URL(result.url);
  if (url.protocol !== 'file:' || url.host || url.search || url.hash) return;
  const entry = path.relative(params.yan_workspace, fileURLToPath(url));
  if (!entry || entry.startsWith('..'+path.sep) || path.isAbsolute(entry) || !/\.html?$/i.test(entry)) return;
  const { inspectPreview } = require('../preview/playback-files.cjs');
  const check = await inspectPreview({workspace:params.yan_workspace, root:path.dirname(entry), entry});
  if (check.ok) put(key(params.yan_workspace,entry,check.revision),require('electron').nativeImage.createFromBuffer(Buffer.from(result.image.data,'base64')));
}

module.exports = { configure, key, put, get, fromAcceptance };
