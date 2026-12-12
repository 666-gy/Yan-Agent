'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { declaration, visibleText, previewCandidate } = require('../renderer/preview-playback');
const { combineSystem } = require('../lib/kernel-policy');
const line = (root = 'site', entry = 'site/index.html') => `<!-- yan-preview ${JSON.stringify({ root, entry })} -->`;
const link = '[成品](<C:/工作/site/index.html>)';

test('terminal comment preserves the normal link and supports workspace root', () => {
  const text = `${link}\r\n\r\n${line()}\r\n`;
  assert.deepEqual(declaration(text), { root: 'site', entry: 'site/index.html' });
  assert.deepEqual(declaration(line('.', '页面/index.html')), { root: '.', entry: '页面/index.html' });
  assert.equal(visibleText(text), link);
  assert.match(combineSystem({providerId:'openai'}), /standalone final line outside code fences: <!-- yan-preview/);
});

test('links, prose, nonterminal and quoted/code examples do not declare previews', () => {
  for (const text of [link, `example ${line()}`, `> ${line()}`, `    ${line()}`, '`' + line() + '`',
    `${line()}\nend`, '```html\n' + line() + '\n```', '````md\n```\n' + line(), `~~~html\n${line()}`]) {
    assert.equal(declaration(text), null, text);
    assert.equal(visibleText(text), text);
  }
  assert.ok(declaration('```js\nfn()\n```\n' + line()));
});

test('invalid or oversized footer is hidden but cannot dispatch; a streamed footer stays hidden', () => {
  for (const item of [line('site', 'sitemap/a.html'), line('site', 'site/../a.html'), line('.', '/a.html'),
    line('.', 'C:/a.html'), line('.', 'a\\b.html'), line('.', 'a.js'), line(null), line('', 'a.html'),
    line('.', 'a'.repeat(2100) + '.html'), '<!-- yan-preview null -->', '<!-- yan-preview {"extra":1,"root":".","entry":"a.html"} -->']) {
    assert.equal(declaration(link + '\n' + item), null);
    assert.equal(visibleText(link + '\n' + item), link);
  }
  for (const partial of ['<!--', '<!-- yan-pre', '<!-- yan-preview {"root":']) {
    assert.equal(visibleText(link + '\n' + partial, true), link);
  }
});

test('final HTML delivery links can stand alone, including Windows paths and older replies', async () => {
  assert.deepEqual(await previewCandidate(link + '\n\n一张会动的海岸骑行海报。'), { links: ['C:/工作/site/index.html'] });
  for (const [text, expected] of [
    ['- [成品](<页面/鹈鹕 (1).HTM>)', '页面/鹈鹕 (1).HTM'],
    [String.raw`[成品](<C:\工作\骑行.htm>)`, 'C:/工作/骑行.htm'],
    ['| 成品 |\n| --- |\n| [播放](file:///C:/My%20Project/%E9%B8%9F.html) |', 'C:/My Project/鸟.html'],
    ['[成品](./site/a.html)\n[播放](./site/a.html)', './site/a.html'],
  ]) assert.deepEqual(await previewCandidate(text), { links: [expected] }, text);
  const two = '[首页](index.html) [帮助](help.html)';
  assert.deepEqual(await previewCandidate(two), { links: ['index.html', 'help.html'] });
  assert.deepEqual(await previewCandidate(two + '\n' + line('.', 'index.htm')), { root: '.', entry: 'index.htm' });
  assert.match((await previewCandidate('文'.repeat(200001) + '\n' + link)).reason, /回复过长/);
  for (const invalid of ['<!-- yan-preview nope -->', '<!-- yan-preview {"root":', line('site', '../index.html')]) {
    assert.match((await previewCandidate(link + '\n' + invalid)).reason, /声明无效/);
    assert.equal(visibleText(link + '\n' + invalid), link);
  }
});

test('examples, citations to source lines, remote sites and attachments never become a playback request', async () => {
  for (const text of ['index.html', '`' + link + '`', '```md\n' + link + '\n```', '~~~\n' + link + '\n~~~',
    '> ' + link, '    ' + link, '[一行](C:/work/index.html:34)', '[文档](https://example.org/index.html)',
    '[共享文件](file://other/share/index.html)', '[地址](//other/index.html)', '![图](site/index.html)', '<!-- ' + link + ' -->']) {
    assert.equal(await previewCandidate(text), null, text);
  }
});
