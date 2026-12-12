'use strict';

const { parentPort, workerData: file } = require('node:worker_threads');
const path = require('node:path');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
// The worker runs from the unpacked directory. Production dependencies live in app.asar.
const load = createRequire(__filename.replace(/app\.asar\.unpacked([\\/])/, 'app.asar$1'));

async function preview() {
  const ext = path.extname(file).toLowerCase();
  const buffer = await fs.readFile(file);
  if (ext === '.doc') {
    const WordExtractor = load('word-extractor');
    return { kind: 'word', text: (await new WordExtractor().extract(buffer)).getBody() };
  }
  if (ext === '.docx') {
    const result = await load('mammoth').convertToHtml({ buffer }, { externalFileAccess: false });
    return { kind: 'word', html: result.value };
  }
  const xlsx = load('@e965/xlsx');
  const book = xlsx.read(buffer, { type: 'buffer', cellHTML: false });
  const sheets = book.SheetNames.map(name => {
    const sheet = book.Sheets[name];
    const cells = {};
    let rows = 0;
    let columns = 0;
    for (const [address, cell] of Object.entries(sheet)) {
      if (!/^[A-Z]+[1-9]\d*$/.test(address)) continue;
      const value = xlsx.utils.format_cell(cell) || (cell.f ? '=' + cell.f : '');
      if (!value) continue;
      const { r, c } = xlsx.utils.decode_cell(address);
      (cells[r] ||= {})[c] = value;
      rows = Math.max(rows, r + 1);
      columns = Math.max(columns, c + 1);
    }
    return { name, cells, rows, columns };
  });
  return { kind: 'spreadsheet', sheets };
}

preview().then(result => parentPort.postMessage(result)).catch(() => {
  parentPort.postMessage({ error: '无法解析文档，请确认文件格式正确、未损坏且未加密。' });
});
