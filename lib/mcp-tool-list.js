'use strict';

// MCP cursors are opaque. Only publish a catalog once its last page arrived.
async function readMcpToolList(requestPage, maxBytes = Infinity) {
  const tools = [], cursors = new Set();
  let cursor, bytes = 0;
  for (;;) {
    const page = await requestPage(cursor === undefined ? {} : { cursor });
    if (!Array.isArray(page?.tools)) throw new Error('MCP tools/list 返回无效');
    if (Number.isFinite(maxBytes)) {
      bytes += Buffer.byteLength(JSON.stringify(page));
      if (bytes > maxBytes) throw new Error('MCP 工具清单超过连接的响应大小限制');
    }
    for (const tool of page.tools) tools.push(tool);
    cursor = page.nextCursor;
    if (cursor == null || cursor === '') return tools;
    if (typeof cursor !== 'string' || cursors.has(cursor)) throw new Error('MCP 分页游标无效或循环');
    cursors.add(cursor);
  }
}

module.exports = { readMcpToolList };
