// 示例扩展：左侧工具栏「消粪」。
// 这段代码由宿主在页面里执行，YanExt 是宿主注入的全局对象。
// 它只拿到一个受限 API：不能读文件、不能发任意 IPC。
YanExt.register({
  id: 'muck',
  title: '消粪',
  icon: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 2.5l7 7"/><path d="M18 6l-6.8 6.8"/><path d="M11.2 12.8C8.4 11.6 5 13.2 4 16.6L3 20l3.4-1c3.4-1 5-4.4 3.8-7.2z"/><path d="M7.5 16.5l2 2"/></svg>',
  render(host, api) {
    host.innerHTML = `
      <div class="ui-ext-label">当前占用</div>
      <div class="ui-ext-value" data-mem>—</div>
      <button class="ui-ext-pill" data-purge type="button">开始消粪 💩</button>
      <div class="ui-ext-hint" data-hint>只清可再生成的缓存，不动会话与配置</div>`;
    const mem = host.querySelector('[data-mem]');
    const hint = host.querySelector('[data-hint]');
    const button = host.querySelector('[data-purge]');
    let alive = true;

    const refresh = async () => {
      const stats = await api.call('app.memory');
      if (!alive) return;
      mem.textContent = stats && stats.ok ? api.formatBytes(stats.bytes) : '读取失败';
    };
    refresh();
    const timer = setInterval(refresh, 2000);

    button.addEventListener('click', async () => {
      button.disabled = true;
      hint.classList.remove('is-error');
      hint.textContent = '正在清理…';
      const result = await api.call('cache.purge');
      if (!alive) return;
      button.disabled = false;
      if (result && result.ok) {
        hint.textContent = result.freedBytes
          ? `已清理 ${api.formatBytes(result.freedBytes)} · ${result.removedCount} 个文件`
          : '没有可清理的缓存';
        refresh();
      } else {
        hint.classList.add('is-error');
        hint.textContent = (result && result.error) || '清理失败';
      }
    });

    return () => {
      alive = false;
      clearInterval(timer);
    };
  }
});
