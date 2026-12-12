'use strict';
window.YanPanelMessageDock = (() => {
  let button, host, drag, observer, shield, panel, opened = false, moved = false, homes = [], contextKey = '', motion;
  function animatePanel(opening) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
    panel.style.transformOrigin = `${corner.right ? 'right' : 'left'} ${corner.bottom ? 'bottom' : 'top'}`;
    const small = { opacity: 0, transform: `translateY(${corner.bottom ? 10 : -10}px) scale(.92)` };
    const full = { opacity: 1, transform: 'translateY(0) scale(1)' };
    return panel.animate(opening ? [small, full] : [full, small], { duration: opening ? 200 : 160, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
  function collapse() {
    if (!opened || motion) return;
    closeTaskActionsMenu(); closeTaskCapsulePanel(); setAttachmentMenuOpen(false);
    motion = animatePanel(false);
    if (!motion) { setOpen(false); return; }
    motion.finished.then(() => { motion = null; setOpen(false); }).catch(() => {});
  }
  const $ = selector => document.querySelector(selector);
  function syncInputLayout() {
    if (!opened) return;
    const footer = panel.querySelector('.panel-message-footer'), input = $('#composerInput');
    const style = getComputedStyle(input), footerStyle = getComputedStyle(footer);
    const buttons = ['#attachBtn', '#panelMessageControlsBtn', '#sendBtn'].map(selector => $(selector));
    const available = footer.clientWidth - parseFloat(footerStyle.paddingLeft) - parseFloat(footerStyle.paddingRight)
      - buttons.reduce((sum, node) => sum + node.offsetWidth, 0) - 3 * parseFloat(footerStyle.columnGap);
    const probe = document.createElement('div');
    probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;width:${Math.max(1, available)}px;font:${style.font};line-height:26px;white-space:pre-wrap;overflow-wrap:anywhere;`;
    probe.textContent = input.innerText + '\u200b'; footer.append(probe);
    const multiline = probe.clientHeight > 27; probe.remove();
    footer.classList.toggle('is-multiline', multiline);
  }
  let controls, controlsButton, controlHome;
  function closeControls() {
    if (!controls || (controls.hidden && !controlHome)) return;
    if (controlHome?.node.id === 'modelQuickMenu') closeModelPicker();
    if (controlHome?.node.id === 'accessModeMenu') setAccessModeMenuOpen(false);
    if (controlHome) { controlHome.marker.after(controlHome.node); controlHome.marker.remove(); controlHome = null; }
    controls.hidden = true; controlsButton.setAttribute('aria-expanded', 'false');
  }
  function showControl(kind) {
    closeControls();
    setAttachmentMenuOpen(false);
    controls.hidden = false; controlsButton.setAttribute('aria-expanded', 'true');
    controls.querySelector('.panel-message-control-summary').hidden = kind !== 'summary';
    if (kind === 'summary') {
      const modelRow = controls.querySelector('[data-dock-control="model"]');
      modelRow.querySelector('.panel-message-control-icon').innerHTML = $('#modelPill .model-control-icon').outerHTML;
      modelRow.querySelector('.panel-message-control-label').textContent = `${$('#modelPillName').textContent} ${$('#modelPillSpeed').textContent}`;
      const accessRow = controls.querySelector('[data-dock-control="access"]');
      accessRow.querySelector('.panel-message-control-icon').innerHTML = $('#accessModePill .access-mode-pill-icon').innerHTML;
      accessRow.querySelector('.panel-message-control-label').textContent = $('#accessModePillName').textContent;
      accessRow.dataset.mode = getCurrentAccessMode();
      controls.dataset.view = 'summary'; return;
    }
    if (kind === 'model') { setModelQuickMenuOpen(true); } else setAccessModeMenuOpen(true);
    const node = $(kind === 'model' ? '#modelQuickMenu' : '#accessModeMenu');
    if (node.classList.contains('hidden')) { closeControls(); return; }
    const marker = document.createComment('dock-control-home'); node.before(marker); controlHome = { node, marker };
    controls.append(node); controls.dataset.view = kind;
  }
  function setOpen(next) {
    if (opened === next) return;
    if (motion) { motion.cancel(); motion = null; }
    if (!next) {
      closeControls();
      closeTaskActionsMenu(); closeTaskCapsulePanel(); setAttachmentMenuOpen(false);
      for (const { node, marker } of homes.reverse()) { marker.after(node); marker.remove(); }
      homes = [];
    }
    opened = next;
    $('#app').classList.toggle('panel-message-expanded', next);
    panel.hidden = !next; button.hidden = next;
    button.setAttribute('aria-expanded', String(next));
    $('#composerInput').setAttribute('aria-multiline', 'true');
    if (next) {
      panel.querySelector('.panel-message-title').textContent = $('#taskBarTitle').textContent;
      const slots = [['#taskBarMoreBtn', '.panel-message-header'], ['#taskCapsuleBtn', '.panel-message-header'], ['#chatScroll', '.panel-message-body'], ['.attachment-action-wrap', '.panel-message-footer'], ['#composerInput', '.panel-message-footer'], ['#sendBtn', '.panel-message-footer'], ['#attachments', '.panel-message-attachments'], ['#taskCapsulePanel', null]];
      for (const [selector, slot] of slots) {
        const node = $(selector), marker = document.createComment('dock-home'); node.before(marker);
        homes.push({ node, marker }); (slot ? panel.querySelector(slot) : panel).append(node);
      }
      const menu = $('#attachmentMenu'), marker = document.createComment('dock-menu-home'); menu.before(marker);
      homes.push({ node: menu, marker }); panel.querySelector('.panel-message-footer').append(menu);
      panel.querySelector('.panel-message-footer').insertBefore(controlsButton, $('#sendBtn'));
      syncInputLayout();
      panel.style.left = corner.right ? 'auto' : '16px'; panel.style.right = corner.right ? '16px' : 'auto';
      panel.style.top = corner.bottom ? 'auto' : '16px'; panel.style.bottom = corner.bottom ? '16px' : 'auto';
      panel.style.height = `${Math.floor(host.clientHeight * .75)}px`;
      motion = animatePanel(true);
      if (motion) { const entering = motion; entering.finished.then(() => { if (motion === entering) motion = null; }).catch(() => {}); }
      requestAnimationFrame(() => { scrollChatToBottom({ instant: true, force: true }); $('#composerInput').focus({ preventScroll: true }); });
    } else snap();
  }
  let corner = { right: true, bottom: true };
  const bounds = () => ({ x: Math.max(16, host.clientWidth - 64), y: Math.max(16, host.clientHeight - 64) });
  function snap() {
    if (opened) { panel.style.height = `${Math.floor(host.clientHeight * .75)}px`; return; }
    if (!button || button.hidden || drag) return;
    const max = bounds();
    button.style.transform = `translate(${corner.right ? max.x : 16}px, ${corner.bottom ? max.y : 16}px)`;
  }
  function init() {
    host = document.querySelector('#rightSidebar .rs-content');
    button = document.createElement('button');
    button.id = 'panelMessageDock'; button.type = 'button'; button.hidden = true;
    button.className = 'panel-message-dock'; button.title = '拖动至角落'; button.setAttribute('aria-label', '拖动消息按钮');
    button.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-keyline-icon="message"><path d="M4.5686 16.353 C2.915 14.8839 2 12.9769 2 11 C2 6.5817 6.4772 3 12 3 C17.5228 3 22 6.5817 22 11 C22 15.4183 17.5228 19 12 19 C11.1845 19 10.3721 18.9202 9.5808 18.7624 L5 21 L4.5686 16.353 Z" fill="none"/></svg>';
    host.append(button);
    panel = document.createElement('section'); panel.id = 'panelMessageExpanded'; panel.className = 'panel-message-expanded-panel'; panel.hidden = true;
    panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', '任务聊天');
    panel.innerHTML = '<header class="panel-message-header"><button type="button" class="task-bar-icon-btn" data-panel-message-collapse aria-label="收起输入框">−</button><strong class="panel-message-title"></strong></header><div class="panel-message-body"></div><div class="panel-message-attachments"></div><div class="panel-message-footer"></div>';
    host.append(panel); button.setAttribute('aria-controls', panel.id);
    new MutationObserver(syncInputLayout).observe($('#composerInput'), { subtree: true, childList: true, characterData: true });
    new ResizeObserver(syncInputLayout).observe(panel.querySelector('.panel-message-footer'));
    controlsButton = document.createElement('button'); controlsButton.type = 'button'; controlsButton.id = 'panelMessageControlsBtn'; controlsButton.className = 'composer-icon-btn'; controlsButton.title = '模型和权限'; controlsButton.setAttribute('aria-label', '模型和权限'); controlsButton.setAttribute('aria-expanded', 'false');
    controlsButton.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-keyline-icon="sliders-2-horizontal"><path d="M6 7C6 5.3431 7.3431 4 9 4L11 4C12.6569 4 14 5.3431 14 7C14 8.6569 12.6569 10 11 10L9 10C7.3431 10 6 8.6569 6 7ZM10 17C10 15.3431 11.3431 14 13 14L15 14C16.6569 14 18 15.3431 18 17C18 18.6569 16.6569 20 15 20L13 20C11.3431 20 10 18.6569 10 17ZM3 7H6M14 7H21M3 17H10M18 17H21"/></svg>';
    controls = document.createElement('section'); controls.id = 'panelMessageControls'; controls.hidden = true; controls.setAttribute('role', 'dialog'); controls.setAttribute('aria-label', '模型和权限');
    controls.innerHTML = '<div class="panel-message-control-summary">' + ['model', 'access'].map(kind => `<button type="button" data-dock-control="${kind}"><span class="panel-message-control-icon" aria-hidden="true"></span><span class="panel-message-control-label"></span><svg class="panel-message-control-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${MAIN_MODEL_CHEVRON_RIGHT}"/></svg></button>`).join('') + '</div>';
    panel.querySelector('.panel-message-footer').append(controls);
    controlsButton.addEventListener('click', () => controls.hidden ? showControl('summary') : closeControls());
    controls.querySelectorAll('[data-dock-control]').forEach(node => node.addEventListener('click', () => showControl(node.dataset.dockControl)));
    document.addEventListener('pointerdown', event => { if (!controls.hidden && !event.target.closest('#panelMessageControls, #panelMessageControlsBtn')) closeControls(); });
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && !controls.hidden) { event.preventDefault(); event.stopImmediatePropagation(); closeControls(); } }, true);
    new MutationObserver(() => { if (controlHome?.node.classList.contains('hidden')) closeControls(); }).observe(controls, { subtree: true, attributes: true, attributeFilter: ['class'] });
    panel.querySelector('[data-panel-message-collapse]').addEventListener('click', collapse);
    button.addEventListener('click', () => { if (!moved) setOpen(true); moved = false; });
    const header = panel.querySelector('.panel-message-header');
    let panelDrag;
    header.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest('button') || motion) return;
      event.preventDefault(); closeControls(); setAttachmentMenuOpen(false);
      const area = host.getBoundingClientRect(), box = panel.getBoundingClientRect();
      panelDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: box.left - area.left, top: box.top - area.top, scale: area.width / host.clientWidth };
      shield = document.createElement('div'); shield.className = 'panel-message-drag-shield'; host.append(shield);
      header.setPointerCapture(event.pointerId); header.classList.add('dragging');
    });
    header.addEventListener('pointermove', event => {
      if (!panelDrag || event.pointerId !== panelDrag.id) return;
      const d = panelDrag;
      const x = Math.max(16, Math.min(host.clientWidth - panel.offsetWidth - 16, (d.left + event.clientX - d.x) / d.scale));
      const y = Math.max(16, Math.min(host.clientHeight - panel.offsetHeight - 16, (d.top + event.clientY - d.y) / d.scale));
      Object.assign(panel.style, { left: `${x}px`, top: `${y}px`, right: 'auto', bottom: 'auto' });
      corner = { right: x + panel.offsetWidth / 2 > host.clientWidth / 2, bottom: y + panel.offsetHeight / 2 > host.clientHeight / 2 };
    });
    const finishPanelDrag = event => {
      if (!panelDrag || event.pointerId !== panelDrag.id) return;
      panelDrag = null; shield?.remove(); shield = null; header.classList.remove('dragging');
      if (header.hasPointerCapture(event.pointerId)) header.releasePointerCapture(event.pointerId);
    };
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) header.addEventListener(event, finishPanelDrag);
    button.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault();
      moved = false;
      shield = document.createElement('div'); shield.className = 'panel-message-drag-shield'; host.append(shield);
      const box = button.getBoundingClientRect(), area = host.getBoundingClientRect();
      const scale = area.width / host.clientWidth;
      drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, dx: event.clientX - box.left, dy: event.clientY - box.top, scale, x: (box.left - area.left) / scale, y: (box.top - area.top) / scale };
      button.classList.add('dragging'); button.setPointerCapture(event.pointerId);
    });
    button.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.id) return;
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 5) moved = true;
      const area = host.getBoundingClientRect(), max = bounds();
      drag.x = Math.max(16, Math.min(max.x, (event.clientX - area.left - drag.dx) / drag.scale));
      drag.y = Math.max(16, Math.min(max.y, (event.clientY - area.top - drag.dy) / drag.scale));
      button.style.transform = `translate(${drag.x}px, ${drag.y}px)`;
    });
    const finish = event => {
      if (!drag || event.pointerId !== drag.id) return;
      const max = bounds();
      corner = { right: drag.x > (max.x + 16) / 2, bottom: drag.y > (max.y + 16) / 2 };
      drag = null; shield?.remove(); shield = null; button.classList.remove('dragging'); snap();
      if (button.hasPointerCapture(event.pointerId)) button.releasePointerCapture(event.pointerId);
    };
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(name, finish);
    observer = new ResizeObserver(snap); observer.observe(host);
  }
  return { get opened() { return opened; }, close() { if (opened) setOpen(false); }, sync(show, target) {
    if (!button && !show) return;
    if (!button) init();
    const nextKey = `${currentMainPage}:${state.currentSession?.id}:${activeRightSidebarTab}`;
    if (opened && nextKey !== contextKey) setOpen(false);
    contextKey = nextKey;
    if (!show || (target && target !== host)) { if (opened) setOpen(false); }
    if (target && host !== target) { observer.unobserve(host); host = target; host.append(button, panel); observer.observe(host); }
    button.hidden = !show || opened;
    if (!show && drag) { const id = drag.id; drag = null; shield?.remove(); shield = null; button.classList.remove('dragging'); if (button.hasPointerCapture(id)) button.releasePointerCapture(id); }
    if (show) snap();
  } };
})();
