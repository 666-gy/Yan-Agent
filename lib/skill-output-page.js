'use strict';

// V2 truncates the joined MCP text at 50 KiB / 2,000 lines. Our one text
// block is compact JSON, so embedded newlines are escaped and only bytes bind.
const MAX_PAGE_BYTES = 50 * 1024;

function utf8Boundary(bytes, end) {
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return end;
}

// Preserve the logical chunk indices issued by earlier read_skill plans.
function chunkOffsets(bytes, chunkBytes) {
  const offsets = [0];
  let end = 0;
  do {
    const start = end;
    end = utf8Boundary(bytes, Math.min(bytes.length, start + chunkBytes));
    if (end === start && end < bytes.length) throw new Error('Skill chunk size is too small for a UTF-8 character.');
    offsets.push(end);
  } while (end < bytes.length);
  return offsets;
}

// Measure the actual tool text, including the envelope, continuation, and any
// preceding batch entries. Return null if even one more character cannot fit.
function fitSkillPage(bytes, offset, targetBytes, render) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length || utf8Boundary(bytes, offset) !== offset) {
    throw new Error('byte_offset 必须是当前读取范围内的 UTF-8 字符边界。');
  }
  const candidate = end => {
    const page = render(bytes.toString('utf8', offset, end), end);
    return Buffer.byteLength(JSON.stringify(page), 'utf8') <= MAX_PAGE_BYTES ? page : null;
  };
  const last = utf8Boundary(bytes, Math.min(bytes.length, offset + Math.min(targetBytes, MAX_PAGE_BYTES)));
  // A final page omits its continuation and may fit even when a partial page
  // of nearly the same size would overflow.
  let best = candidate(last);
  if (best || last === offset) return best;
  let low = offset + 1;
  let high = last - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const end = utf8Boundary(bytes, mid);
    const page = end > offset ? candidate(end) : null;
    if (page) best = page;
    if (page || end === offset) low = mid + 1;
    else high = mid - 1;
  }
  return best;
}

module.exports = { chunkOffsets, fitSkillPage };
