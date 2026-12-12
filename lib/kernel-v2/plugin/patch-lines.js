import fs from 'node:fs';
import path from 'node:path';

const marker = /^@@ Yan replace lines (\d+)-(\d+)$/;
const keyFor = (session, file) => JSON.stringify([session, process.platform === 'win32' ? file.toLowerCase() : file]);

// Remember only numbered lines actually returned by a read. No writes here:
// the existing locked, permission-checked native patch tool owns mutations.
export function createPatchLineRefs(directory) {
  const reads = new Map();
  function observe(session, args, output) {
    const file = args.path || args.filePath;
    if (typeof file !== 'string') return;
    const key = keyFor(session, path.resolve(directory, file));
    reads.delete(key);
    if (typeof output !== 'string' || output.length > 128 * 1024) return;
    const lines = output.split(/\r?\n/);
    const header = /^Read file .+, lines (\d+)-(\d+)$/.exec(lines[0]);
    if (!header) return;
    const start = Number(header[1]), end = Number(header[2]), visible = [];
    for (let i = 1; i < lines.length && start + i - 1 <= end; i++) {
      const prefix = `${start + i - 1}: `;
      if (!lines[i].startsWith(prefix)) break;
      visible.push(lines[i].slice(prefix.length));
    }
    if (visible.length) reads.set(key, { start, visible });
    if (reads.size > 64) reads.delete(reads.keys().next().value);
  }
  function expand(session, text) {
    if (typeof text !== 'string' || !/^@@ Yan replace lines /m.test(text)) return text;
    const lines = text.split(/\r?\n/), out = [];
    let target = '', current, haystack, previousEnd = 0, replacement = false;
    const fail = () => { throw new Error('Patch line reference unavailable, changed, or ambiguous. Read the range again or use an ordinary exact patch.'); };
    for (const line of lines) {
      if (line.startsWith('*** ')) {
        target = line.startsWith('*** Update File: ') ? line.slice('*** Update File: '.length).trim() : '';
        current = null; previousEnd = 0; replacement = false;
      }
      const ref = marker.exec(line);
      if (!ref) {
        if (line.startsWith('@@')) replacement = false;
        if (replacement && !line.startsWith('+')) fail();
        out.push(line); continue;
      }
      if (!target) fail();
      const file = path.resolve(directory, target), saved = reads.get(keyFor(session, file));
      const start = Number(ref[1]), end = Number(ref[2]);
      if (!saved || start < saved.start || end >= saved.start + saved.visible.length || start <= previousEnd || end < start) fail();
      previousEnd = end;
      if (!current) {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > 4 * 1024 * 1024) fail();
        current = fs.readFileSync(file, 'utf8').split(/\r?\n/);
        haystack = '\n' + current.join('\n') + '\n';
      }
      const old = saved.visible.slice(start - saved.start, end - saved.start + 1);
      if (!old.every((s, i) => current[start - 1 + i] === s)) fail();
      // Native hunks match by content. Never expand a block that could land
      // at another location. Use a linear substring search with line bounds.
      const needle = '\n' + old.join('\n') + '\n';
      if (haystack.indexOf(needle) !== haystack.lastIndexOf(needle)) fail();
      out.push('@@', ...old.map(s => '-' + s));
      replacement = true;
    }
    return out.join('\n');
  }
  return { observe, expand };
}
