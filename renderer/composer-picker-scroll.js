/* One edge rail follows whichever picker list is visible; the list keeps native scrolling. */
(() => {
  const menu = document.getElementById('attachmentMenu');
  const rail = document.getElementById('composerPickerScrollRail');
  const thumb = rail.firstElementChild;
  const panes = { main: document.getElementById('composerAddMainView'), config: document.getElementById('composerConfigList') };
  let frame = 0, grab = 0;

  function sync() {
    frame = 0;
    const pane = panes[menu.dataset.view];
    rail.hidden = !pane?.clientHeight || pane.scrollHeight <= pane.clientHeight;
    if (rail.hidden) return;
    const h = rail.clientHeight;
    const size = Math.min(h, Math.max(24, h * pane.clientHeight / pane.scrollHeight));
    const fraction = pane.scrollTop / (pane.scrollHeight - pane.clientHeight);
    thumb.style.height = `${size}px`;
    thumb.style.top = `${(h - size) * Math.max(0, Math.min(1, fraction))}px`;
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(sync); }
  function seek(e) {
    const pane = panes[menu.dataset.view];
    const travel = rail.clientHeight - thumb.offsetHeight;
    if (pane && travel > 0) pane.scrollTop = (e.clientY - rail.getBoundingClientRect().top - grab) / travel * (pane.scrollHeight - pane.clientHeight);
  }
  rail.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    grab = e.target === thumb ? e.clientY - thumb.getBoundingClientRect().top : thumb.offsetHeight / 2;
    rail.setPointerCapture(e.pointerId);
    seek(e);
  });
  rail.addEventListener('pointermove', e => { if (rail.hasPointerCapture(e.pointerId)) seek(e); });
  rail.addEventListener('wheel', e => {
    const pane = panes[menu.dataset.view];
    if (!pane || !e.deltaY) return;
    e.preventDefault();
    pane.scrollTop += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? pane.clientHeight : 1);
  }, { passive: false });
  const resize = new ResizeObserver(schedule);
  for (const pane of Object.values(panes)) {
    resize.observe(pane);
    pane.addEventListener('scroll', schedule, { passive: true });
    new MutationObserver(schedule).observe(pane, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  }
  new MutationObserver(schedule).observe(menu, { attributes: true, attributeFilter: ['class', 'data-view'] });
})();
