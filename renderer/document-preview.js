(() => {
  const make = (tag, text) => {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    return element;
  };

  function word(file) {
    const article = make('article');
    article.className = 'pf-word';
    if (file.text != null) {
      article.append(make('pre', file.text));
      return article;
    }
    // Imported markup stays inert. Copy formatting and embedded images only.
    const template = make('template');
    template.innerHTML = file.html;
    const tags = new Set('p h1 h2 h3 h4 h5 h6 ol ul li table thead tbody tr th td em strong u s sup sub br hr blockquote'.split(' '));
    function copy(parent, nodes) {
      for (const node of nodes) {
        if (node.nodeType === Node.TEXT_NODE) { parent.append(node.textContent); continue; }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.localName === 'img') {
          const src = node.getAttribute('src') || '';
          if (/^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i.test(src)) {
            const image = make('img'); image.src = src; image.alt = node.getAttribute('alt') || '';
            parent.append(image);
          }
        } else if (tags.has(node.localName)) {
          const element = make(node.localName);
          if (['td', 'th'].includes(node.localName)) {
            element.colSpan = node.colSpan;
            element.rowSpan = node.rowSpan;
          }
          copy(element, node.childNodes);
          parent.append(element);
        } else if (['a', 'span', 'div'].includes(node.localName)) copy(parent, node.childNodes);
      }
    }
    copy(article, template.content.childNodes);
    return article;
  }

  function columnName(index) {
    let label = '';
    for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
    return label;
  }

  function spreadsheet(sheets) {
    const root = make('section');
    root.className = 'pf-sheet';
    if (!sheets.length) { root.textContent = '工作簿为空'; return root; }
    const tools = make('div');
    tools.className = 'pf-doc-tools';
    const select = make('select');
    select.setAttribute('aria-label', '工作表');
    sheets.forEach(sheet => select.add(new Option(sheet.name)));
    tools.append(select);
    const table = make('table');
    let row = 0, col = 0;
    const step = (label, change) => {
      const button = make('button', label);
      button.onclick = () => { change(); draw(); };
      tools.append(button);
      return button;
    };
    const up = step('上一组行', () => row -= 100);
    const down = step('下一组行', () => row += 100);
    const left = step('上一组列', () => col -= 26);
    const right = step('下一组列', () => col += 26);
    function draw() {
      const sheet = sheets[select.selectedIndex];
      const endRow = Math.min(row + 100, sheet.rows);
      const endCol = Math.min(col + 26, sheet.columns);
      up.disabled = !row; down.disabled = endRow === sheet.rows;
      left.disabled = !col; right.disabled = endCol === sheet.columns;
      up.hidden = down.hidden = sheet.rows <= 100;
      left.hidden = right.hidden = sheet.columns <= 26;
      table.replaceChildren();
      if (!sheet.rows) { table.append(make('caption', '空工作表')); return; }
      const header = table.createTHead().insertRow();
      header.append(make('th', ''));
      for (let c = col; c < endCol; c++) header.append(make('th', columnName(c)));
      const body = table.createTBody();
      for (let r = row; r < endRow; r++) {
        const tr = body.insertRow(); tr.append(make('th', r + 1));
        for (let c = col; c < endCol; c++) tr.append(make('td', sheet.cells[r]?.[c] ?? ''));
      }
    }
    select.onchange = () => { row = col = 0; draw(); };
    root.append(tools, table); draw(); return root;
  }

  window.createDocumentPreview = (file, path) => {
    if (file.kind === 'word') return word(file);
    if (file.kind === 'spreadsheet') return spreadsheet(file.sheets);
    const frame = make('iframe');
    frame.className = 'pf-pdf';
    frame.title = path + ' · PDF 只读预览';
    frame.src = 'pdf-preview.html#' + encodeURIComponent(file.content);
    return frame;
  };
})();
