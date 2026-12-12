'use strict';

// Host chrome only. Never reparent the Electron guest or render device state in it.
window.YanBrowserPhoneShell = (() => {
  const rim = 11, statusHeight = 53;
  const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  function mount(webview) {
    const frame = document.createElement('div');
    frame.className = 'browser-phone-shell';
    frame.innerHTML = `<i class="bp-key mute"></i><i class="bp-key up"></i><i class="bp-key down"></i><i class="bp-key power"></i><i class="bp-band"></i><i class="bp-band low"></i>
      <div class="bp-status" role="group" aria-label="设备状态"><time></time><i class="bp-island" aria-hidden="true"></i><div class="bp-indicators">
        <svg width="20" height="13" viewBox="0 0 20 13" role="img" aria-label="单卡信号满格"><rect y="8" width="3.5" height="5" rx="1.4"/><rect x="5.3" y="5.5" width="3.5" height="7.5" rx="1.4"/><rect x="10.6" y="2.8" width="3.5" height="10.2" rx="1.4"/><rect x="15.9" width="3.5" height="13" rx="1.4"/></svg>
        <svg class="bp-wifi" width="17" height="13" viewBox="0 0 18 14" role="img"><path d="M.1 3.6a13.9 13.9 0 0 1 17.8 0L16 5.7a11 11 0 0 0-14 0zM3.4 7.2a8.9 8.9 0 0 1 11.2 0l-1.9 2a5.9 5.9 0 0 0-7.4 0zM6.8 10.9a3.5 3.5 0 0 1 4.4 0L9 13.4z"/></svg>
        <span class="bp-battery" role="img" aria-label="电量未知"><b>–</b><svg width="7" height="11" viewBox="0 0 7 11"><path d="M5.5 0 0 6.4h3L1.9 11 7 4.5H4z"/></svg></span></div></div>`;
    webview.before(frame);
    const abort = new AbortController(), opts = { signal: abort.signal };
    const clock = frame.querySelector('time'), wifi = frame.querySelector('.bp-wifi'), cell = frame.querySelector('.bp-battery');
    let timer;
    function tick() {
      clearTimeout(timer);
      clock.textContent = timeFormat.format(new Date());
      timer = setTimeout(tick, 60020 - Date.now() % 60000);
    }
    function network() {
      wifi.classList.toggle('offline', !navigator.onLine);
      wifi.setAttribute('aria-label', navigator.onLine ? 'Wi-Fi · 在线' : 'Wi-Fi · 离线');
    }
    tick(); network();
    window.addEventListener('online', network, opts);
    window.addEventListener('offline', network, opts);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { tick(); network(); } }, opts);
    navigator.getBattery?.()?.then?.(battery => {
      if (abort.signal.aborted) return;
      function update() {
        if (!Number.isFinite(battery.level)) return;
        const pct = Math.round(battery.level * 100);
        cell.style.setProperty('--bp-level', `${pct}%`);
        cell.classList.toggle('charging', battery.charging);
        cell.classList.toggle('full', pct === 100);
        cell.querySelector('b').textContent = String(pct);
        cell.setAttribute('aria-label', `电量 ${pct}% · ${battery.charging ? '接电' : '使用电池'}`);
      }
      update();
      battery.addEventListener('levelchange', update, opts);
      battery.addEventListener('chargingchange', update, opts);
    }).catch(() => {}); // A host without battery telemetry retains the unknown mark.
    return {
      fit(viewport, width, height, toolbarHeight) {
        const fw = viewport.width + 2 * rim, fh = viewport.height + 2 * rim + statusHeight;
        const scale = Math.min(1, width / (fw + 24), height / (fh + 24));
        const left = (width - fw * scale) / 2, top = toolbarHeight + (height - fh * scale) / 2;
        Object.assign(frame.style, { width: `${fw}px`, height: `${fh}px`, top: `${top}px`, left: `${left}px`, transform: `scale(${scale})` });
        return { scale, left: left + rim * scale, top: top + (rim + statusHeight) * scale };
      },
      dispose() { abort.abort(); clearTimeout(timer); frame.remove(); }
    };
  }

  function sync(controller, purpose) {
    const vp = controller.responsiveViewport;
    const wanted = controller.agentControlActive && purpose === 'frontend_acceptance' && vp && vp.width >= 320 && vp.width <= 500 && vp.height > vp.width;
    if (!!wanted === !!controller.phoneShell) return false;
    if (wanted) controller.phoneShell = mount(controller.webview);
    else { controller.phoneShell.dispose(); controller.phoneShell = null; }
    controller.panel.classList.toggle('phone-acceptance', !!wanted);
    return true;
  }
  return { sync };
})();
