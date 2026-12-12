'use strict';

// Shared by desktop and WebUI. Source stays in text nodes so copying always
// returns the original code, including after asynchronous highlighting.
(() => {
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const languages = {
    js: ['JavaScript', 'js'], javascript: ['JavaScript', 'js'], mjs: ['JavaScript', 'js'], cjs: ['JavaScript', 'js'],
    ts: ['TypeScript', 'ts'], typescript: ['TypeScript', 'ts'], jsx: ['JSX', 'jsx'], tsx: ['TSX', 'tsx'],
    python: ['Python', 'py'], py: ['Python', 'py'], html: ['HTML', 'html'], xml: ['XML', 'xml'],
    css: ['CSS', 'css'], json: ['JSON', 'json'], yaml: ['YAML', 'yaml'], yml: ['YAML', 'yaml'],
    bash: ['Bash', 'sh'], sh: ['Shell', 'sh'], shell: ['Shell', 'sh'], shellscript: ['Shell', 'sh'],
    powershell: ['PowerShell', 'ps1'], ps1: ['PowerShell', 'ps1'], sql: ['SQL', 'sql'],
    md: ['Markdown', 'md'], markdown: ['Markdown', 'md'], text: ['纯文本', 'txt'], txt: ['纯文本', 'txt'], plaintext: ['纯文本', 'txt']
  };
  const processed = new WeakMap();
  const cache = new Map();
  function render(code, language, copyIcon = '') {
    const raw = String(language || '').trim().toLowerCase();
    const [label, extension] = languages[raw] || [raw || '纯文本', 'txt'];
    return `<div class="md-code-block" data-code-extension="${escape(extension)}"><div class="md-code-header"><span class="md-code-kind"><span class="md-code-symbol" aria-hidden="true">&lt;/&gt;</span>${escape(label)}</span><button type="button" class="md-code-copy" data-state="idle" aria-label="复制整段代码" aria-live="polite" title="复制整段代码">${copyIcon}</button></div><pre><code>${escape(code)}</code></pre></div>`;
  }
  async function highlight(block) {
    const code = block.querySelector('code');
    const extension = block.dataset.codeExtension;
    if (!code || extension === 'txt' || typeof window.YanFileHighlight !== 'function') return;
    const source = code.textContent;
    if (source.length > 50000 || processed.get(code) === source) return;
    processed.set(code, source);
    const key = extension + '\0' + source;
    try {
      let html = cache.get(key);
      if (html === undefined) {
        const lines = await window.YanFileHighlight(source, 'snippet.' + extension);
        if (!lines) return;
        html = lines.map(tokens => tokens.map(token => `<span style="--code-dark:${escape(token.htmlStyle['--shiki-dark'] || '#d4d4d4')};--code-light:${escape(token.htmlStyle.color || '#333333')}">${escape(token.content)}</span>`).join('')).join('\n');
        cache.set(key, html);
        if (cache.size > 64) cache.delete(cache.keys().next().value);
      }
      if (code.isConnected && code.textContent === source) code.innerHTML = html;
    } catch { /* Unknown syntax or an incomplete streamed block stays readable. */ }
  }
  function scan(node) {
    if (node.nodeType !== 1) return;
    if (node.matches('.md-code-block[data-code-extension]')) void highlight(node);
    node.querySelectorAll('.md-code-block[data-code-extension]').forEach(block => void highlight(block));
  }
  function start() {
    scan(document.body);
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) scan(node);
    }).observe(document.body, { childList: true, subtree: true });
  }
  window.YanMessageCode = { render };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
