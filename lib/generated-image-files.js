'use strict';

const fs = require('node:fs');
const path = require('node:path');
const imageExtension = /\.(?:png|jpe?g|webp|gif)$/i;

function imageName(title, prompt, extension) {
  if (!/^(?:png|jpe?g|webp|gif)$/i.test(extension)) throw new Error('未知的图片文件格式');
  const clean = value => String(value || '').normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(imageExtension, '').replace(/^[. ]+|[. ]+$/g, '');
  const brief = String(prompt || '').split(/[\r\n。！？；]/u).find(part => clean(part));
  let stem = Array.from(clean(title) || clean(brief)).slice(0, 48).join('').trim().replace(/[. ]+$/, '') || '生成图片';
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(stem)) stem = '_' + stem;
  return stem + '.' + extension;
}

async function writeImage(root, id, name, buffer) {
  const directory = path.join(root, id);
  await fs.promises.mkdir(directory);
  const file = path.join(directory, name);
  try { await fs.promises.writeFile(file, buffer, { flag: 'wx' }); }
  catch (error) {
    await fs.promises.unlink(file).catch(() => {});
    await fs.promises.rmdir(directory).catch(() => {});
    throw error;
  }
  return file;
}

// Current assets have one named file in an ID directory. Older releases used
// the ID as the filename directly under generated-images.
function findImage(root, id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return '';
  const directory = path.join(root, id);
  if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    const entry = fs.readdirSync(directory, { withFileTypes: true }).find(item => item.isFile() && imageExtension.test(item.name));
    if (entry) return path.join(directory, entry.name);
  }
  for (const ext of ['png', 'jpg', 'jpeg', 'webp', 'gif']) {
    const file = path.join(root, id + '.' + ext);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  return '';
}

module.exports = { imageName, writeImage, findImage };
