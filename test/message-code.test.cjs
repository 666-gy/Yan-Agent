'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function context() {
  const ctx = vm.createContext({ window: {}, document: { readyState: 'loading', addEventListener() {} },
    ICONS: { copy: '' }, escapeHtml: escape, renderMarkdownTables: s => s,
    AGENT_MARKDOWN_IMAGE_PATTERN: /(?!) /g, AGENT_MARKDOWN_LINK_PATTERN: /(?!) /g, AGENT_URL_PATTERN: /(?!) /g });
  vm.runInContext(fs.readFileSync(path.join(root, 'renderer/message-code.js'), 'utf8'), ctx);
  return ctx;
}

for (const file of ['renderer/renderer.js', 'renderer/webui/desktop-messages.js']) {
  test(`${file}: code language aliases, CRLF, markup escaping and exact source survive rendering`, () => {
    const ctx = context();
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const start = source.indexOf('function renderMarkdown(text');
    vm.runInContext(source.slice(start, source.indexOf('\nfunction ', start + 1)), ctx);
    const code = 'const value = "<img src=x onerror=alert(1)>";\n  // **not bold** & `not inline`';
    const html = ctx.renderMarkdown('```js\r\n' + code + '\r\n```');
    assert.match(html, /JavaScript/);
    assert.match(html, /data-code-extension="js"/);
    assert.ok(html.includes(escape(code).replaceAll('"', '&quot;')));
    assert.doesNotMatch(html, /<img|<strong>|\u0000/);
    assert.match(ctx.renderMarkdown('```powershell\nGet-ChildItem\n```'), /PowerShell/);
    assert.match(ctx.renderMarkdown('```text\nplain\n```'), /纯文本/);
    assert.match(ctx.renderMarkdown('```\nplain\n```'), /纯文本/);
    assert.match(ctx.renderMarkdown('```c++\nint n = 1;\n```'), /c\+\+/);
  });
}

test('shipped Shiki bundle produces colored tokens without changing source text', async () => {
  const ctx = vm.createContext({ console });
  vm.runInContext(fs.readFileSync(path.join(root, 'renderer/vendor/project-file-highlight.js'), 'utf8'), ctx);
  for (const [extension, code] of [['js', "const value = 'hello';\nconsole.log(value);"], ['html', '<button>Hi & bye</button>'], ['ps1', 'Get-ChildItem -Path "C:/work"'], ['py', 'def run():\n    return True']]) {
    const lines = await ctx.YanFileHighlight(code, 'sample.' + extension);
    assert.equal(lines.map(line => line.map(token => token.content).join('')).join('\n'), code);
    const colors = new Set(lines.flat().map(token => token.htmlStyle['--shiki-dark']));
    assert.ok(colors.size > 1, extension + ' needs actual syntax colors');
  }
});
