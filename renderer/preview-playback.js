(function () {
  'use strict';

  const marker = '<!-- yan-preview';
  const maxLine = 2048;
  const bindings = new WeakMap();
  const globeIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20"/></svg>';
  // Keyline Icons `globe-cursor` (stroke, MIT) opens the page in the system browser.
  const globeCursorIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2C17.5228 2 22 6.47715 22 12M2 12H22M12 2C14.6667 5 16 8.5 16 12M12 2C9.33333 5 8 8.5 8 12C8 15.5 9.33333 19 12 22M17.7728 21.8371L16.0114 16.3046C15.9534 16.1226 16.1272 15.9519 16.3089 16.0124L21.8399 17.8539C22.0454 17.9223 22.0557 18.2081 21.8557 18.2911L19.4925 19.2715C19.4385 19.2939 19.3949 19.3355 19.3702 19.3882L18.2085 21.8653C18.118 22.058 17.8374 22.0398 17.7728 21.8371Z"/></svg>';

  // Only the last physical line can carry metadata. Look back for Markdown
  // fences only after finding a candidate; ordinary streaming text is cheap.
  function footer(text, streaming = false) {
    if (typeof text !== 'string' || !text) return null;
    const end = text.trimEnd().length;
    const start = text.lastIndexOf('\n', end - 1) + 1;
    if (!text.startsWith(marker, start) && !(streaming && end - start >= 4
      && end - start < marker.length && marker.startsWith(text.slice(start, end)))) return null;
    if (end > start + marker.length && !/[ \t]/.test(text[start + marker.length])) return null;
    const before = text.slice(0, start);
    let fence = '';
    for (const match of before.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
      const [, marks, info] = match;
      if (!fence) {
        if (marks[0] !== '`' || !info.includes('`')) fence = marks;
      } else if (marks.startsWith(fence) && !info.trim()) fence = '';
    }
    if (fence) return null;
    const complete = end - start <= maxLine && text.endsWith('-->', end);
    return { text: before.trimEnd(), json: complete ? text.slice(start + marker.length, end - 3) : '' };
  }

  function visibleText(text, streaming = false) {
    return footer(text, streaming)?.text ?? text;
  }

  function relativePath(path) {
    return typeof path === 'string' && path.length > 0 && !/[\\:\x00-\x1f\x7f]/.test(path)
      && path.split('/').every(part => part && part !== '.' && part !== '..' && part === part.trim());
  }

  function parseDeclaration(tail) {
    if (!tail?.json) return null;
    try {
      const data = JSON.parse(tail.json);
      if (!data || Object.keys(data).length !== 2) return null;
      const { root, entry } = data;
      if (!relativePath(entry) || !/\.html?$/i.test(entry)
        || !(root === '.' || (relativePath(root) && entry.startsWith(root + '/')))) return null;
      return { root, entry };
    } catch { return null; }
  }

  function declaration(text) { return parseDeclaration(footer(text)); }

  function linkedHtmlPath(href) {
    if (typeof href !== 'string') return '';
    let file = href;
    if (/^file:\/\//i.test(href)) {
      try {
        const url = new URL(href);
        if (url.host || /%(?:2f|5c)/i.test(url.pathname)) return '';
        file = decodeURIComponent(url.pathname).replace(/^\/([a-z]:\/)/i, '$1');
      } catch { return ''; }
    } else {
      if (/^www\./i.test(href) || (/^[a-z][\w+.-]*:/i.test(href) && !/^[a-z]:[\\/]/i.test(href))) return '';
      file = href.replace(/(\.html?)[?#].*$/i, '$1');
      try { file = decodeURI(file); } catch { /* The host reports invalid file paths. */ }
    }
    file = file.replaceAll('\\', '/');
    return !file.startsWith('//') && /\.html?$/i.test(file) ? file : '';
  }

  async function previewCandidate(text) {
    const tail = footer(text);
    if (tail) return parseDeclaration(tail) || { reason: '预览声明无效，请指定任务目录内的 HTML 入口和根目录' };
    if (!text || !/\.html?\b/i.test(text) || !/[\[<]/.test(text)) return null;
    if (text.length > 200000) return { reason: '最终回复过长，无法解析页面链接。请在回复末行指定预览入口' };
    // Parse the final reply itself. Rendered links can use a global workspace
    // for relative paths, and a message body can also contain tool history.
    const { lexer } = await import('../node_modules/marked/lib/marked.esm.js');
    const links = new Set();
    function visit(tokens) {
      for (const token of tokens) {
        if (token.type === 'blockquote') continue;
        if (token.type === 'link') {
          const file = linkedHtmlPath(token.href);
          if (file) links.add(file);
        } else if (token.type === 'table') {
          for (const cell of [...token.header, ...token.rows.flat()]) visit(cell.tokens);
        } else if (token.items || token.tokens) visit(token.items || token.tokens);
      }
    }
    visit(lexer(text));
    return links.size ? { links: [...links] } : null;
  }

  function baseName(spec) {
    const file = String(spec?.entry || spec?.links?.[0] || '');
    return file.split(/[\\/]/).filter(part => part && part !== '.').pop() || '页面';
  }

  function bind(body, text, sessionId, currentSessionId) {
    const old = bindings.get(body);
    const eligible = text && sessionId && sessionId === currentSessionId() && body.isConnected;
    if (eligible && old?.sessionId === sessionId && old.text === text) {
      if (old.row && old.row.parentNode !== body) body.appendChild(old.row);
      return;
    }
    old?.row?.remove();
    bindings.delete(body);
    if (!eligible) return;

    const binding = { sessionId, text };
    bindings.set(body, binding);
    const current = () => {
      if (bindings.get(body) !== binding) return false;
      if (body.isConnected && currentSessionId() === sessionId) return true;
      bindings.delete(body);
      binding.row?.remove();
      return false;
    };
    const available = () => typeof window.yan?.previewPlayback === 'function';

    // The card is an opener, not a verdict on the page: whenever the entry can
    // be named, it appears. A page that fails the preview check keeps only the
    // title bar, so the user can still open it from the system browser.
    function render(spec, check) {
      const filename = baseName(spec);
      const request = (action, jobId) => window.yan.previewPlayback({ action, sessionId, ...spec, ...(jobId ? { jobId } : {}) });
      const row = document.createElement('div');
      binding.row = row;
      row.className = 'preview-playback';
      let open = null;
      const header = document.createElement('div'); header.className = 'playback-header';
      const name = document.createElement('span'); name.className = 'playback-name';
      name.textContent = filename; name.title = spec.entry || spec.links?.[0] || filename;
      // The playable card keeps its original single explorer action; only the
      // compact failure bar carries the two-button pill. Both keep the globe.
      header.innerHTML = globeIcon;
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.title = '在资源管理器中打开'; reveal.setAttribute('aria-label', reveal.title);
      reveal.innerHTML = '<img src="assets/windows-explorer.png" alt="">';
      let external = null;
      if (check) {
        reveal.className = 'playback-explorer';
        header.append(name, reveal);
      } else {
        reveal.className = 'playback-action';
        external = document.createElement('button');
        external.type = 'button';
        external.className = 'playback-action playback-external';
        external.title = '在系统浏览器中打开'; external.setAttribute('aria-label', external.title);
        external.innerHTML = globeCursorIcon;
        const actions = document.createElement('div'); actions.className = 'playback-actions';
        actions.append(reveal, external);
        header.append(name, actions);
      }
      row.append(header);
      body.appendChild(row);
      const busy = value => { reveal.disabled = value; if (external) external.disabled = value; if (open) open.disabled = value; };

      async function revealFile() {
        if (reveal.disabled || !current()) return;
        busy(true);
        try {
          if (!available()) throw Error();
          const result = await request('reveal');
          if (!result?.ok) throw Error();
        } catch { /* The folder or file is not there yet. */ }
        finally { busy(false); }
      }
      async function openExternally() {
        if (!external || external.disabled || !current()) return;
        busy(true);
        try {
          if (!available()) throw Error();
          await request('external');
        } catch { /* The system decides how to open the file. */ }
        finally { busy(false); }
      }
      reveal.onclick = revealFile;
      if (external) external.onclick = openExternally;

      // Without a passing check there is no play area at all: only the bar.
      if (!check) return;

      open = document.createElement('button');
      const status = document.createElement('span');
      open.type = 'button';
      open.className = 'playback-cover';
      const label = value => { open.title = value; open.setAttribute('aria-label', value); };
      label('播放 ' + filename);
      open.innerHTML = '<span class="playback-play" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.5 4.6c0-.9 1-1.4 1.7-.9l12 7.4a1 1 0 0 1 0 1.8l-12 7.4c-.7.5-1.7 0-1.7-.9Z"/></svg></span>';
      function poster(src) {
        if (!src?.startsWith('data:image/jpeg;base64,')) return;
        let img = open.querySelector('img');
        if (!img) { img = document.createElement('img'); img.alt = ''; open.prepend(img); }
        img.onload = () => {
          const ratio = img.naturalWidth / img.naturalHeight;
          open.classList.toggle('cropped', Number.isFinite(ratio) && ratio < 2.38);
        };
        img.src = src;
      }
      if (check.cover) poster(check.cover);
      else if (check.pending) {
        // Wait for the existing capture once. The play button is already usable.
        void request('cover').then(info => { if (current()) poster(info?.cover); }).catch(() => {});
      }
      status.setAttribute('role', 'status');
      row.append(open, status);

      async function play() {
        if (open.disabled || !current()) return;
        let job;
        busy(true);
        status.textContent = '';
        label('正在打开 ' + filename);
        try {
          if (!available()) throw Error();
          job = await request('start');
          if (!job?.ok || !job.url || !job.jobId) throw Error();
          if (!current()) throw Error();
          if (typeof window.openPlaybackPreviewTab !== 'function') throw Error();
          const loaded = await window.openPlaybackPreviewTab(job.url);
          if (loaded === false || loaded?.ok === false) throw Error();
          label('播放 ' + filename);
          // A card that started without a cover fills it in once the page plays.
          if (current()) void request('inspect').then(info => {
            if (!current()) return;
            if (info?.cover) return poster(info.cover);
            if (info?.pending) return request('cover').then(more => { if (current()) poster(more?.cover); });
          }).catch(() => {});
        } catch {
          if (job?.jobId) { try { await request('discard', job.jobId); } catch { /* Nothing left to report. */ } }
          if (current()) { label('播放 ' + filename); status.textContent = '暂时无法打开，请稍后再试'; }
        } finally { busy(false); }
      }
      open.onclick = play;
    }

    void (async () => {
      let candidate;
      try { candidate = await previewCandidate(text); } catch { return; }
      // Without one identifiable page there is nothing to put on a card; the
      // reply keeps its ordinary links.
      if (!current() || !candidate || candidate.reason) return;
      let check = null;
      try {
        if (available()) check = await window.yan.previewPlayback({ action: 'inspect', sessionId, ...candidate });
      } catch { check = null; }
      if (!current()) return;
      if (!check?.ok) {
        // Links that cannot name a single page (several HTML files, outside the
        // task directory) would only produce a dead card.
        if (check?.retryable === false) return;
        return render(candidate, null);
      }
      if (candidate.entry) return render(candidate, check);
      if (!check.root || !check.entry) return render(candidate, null);
      render({ root: check.root, entry: check.entry }, check);
    })();
  }

  const api = { declaration, visibleText, previewCandidate, bind };
  if (typeof window !== 'undefined') window.YanPreviewPlayback = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
