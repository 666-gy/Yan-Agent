'use strict';

window.YanAgentLibraryTools = (() => {
  const paths = {
    mcp: 'M12 3L5 3C3.3431 3 2 4.3431 2 6L2 14C2 15.6569 3.3431 17 5 17L19 17C20.6569 17 22 15.6569 22 14L22 13M12 17L12 21M8 21L16 21M19 3L19 9M16 6L22 6',
    tool: 'M18.682 8.8536L20.2678 7.2678C20.4553 7.0802 20.7097 6.9749 20.9749 6.9749C21.4902 6.9749 21.9211 7.3664 21.9703 7.8794C21.9901 8.0857 22 8.2928 22 8.5C22 12.0899 19.0899 15 15.5 15C11.9101 15 9 12.0899 9 8.5C9 4.9101 11.9101 2 15.5 2C15.7072 2 15.9143 2.0099 16.1206 2.0297C16.6336 2.0789 17.0251 2.5098 17.0251 3.0251C17.0251 3.2903 16.9198 3.5447 16.7322 3.7322L15.1464 5.318C14.6776 5.7869 14.4142 6.4227 14.4142 7.0858C14.4142 8.4665 15.5335 9.5858 16.9142 9.5858C17.5773 9.5858 18.2131 9.3224 18.682 8.8536ZM15.3955 14.9992C15.3688 14.9987 15.342 14.9985 15.3152 14.9985C13.9891 14.9985 12.7173 15.5253 11.7797 16.463L7.1213 21.1213C6.5587 21.6839 5.7956 22 5 22C3.3431 22 2 20.6569 2 19C2 18.2044 2.3161 17.4413 2.8787 16.8787L7.537 12.2203C8.4747 11.2827 9.0015 10.0109 9.0015 8.6848C9.0015 8.658 9.0013 8.6312 9.0008 8.6045'
  };
  const icons = { mcp: 'monitor-2-plus', tool: 'wrench' };
  let version = 0;
  async function render(agent) {
    const token = ++version;
    const target = document.getElementById('agentLibraryTools');
    target.textContent = '正在读取工具目录…';
    try {
      const rows = await api.getCustomAgentExposure(agent.id);
      if (token !== version) return;
      target.innerHTML = rows.map(row => `<article class="agent-tool-card" data-tool-kind="${row.kind}"><div class="skill-card-logo" aria-hidden="true"><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" data-keyline-icon="${icons[row.kind]}"><path d="${paths[row.kind]}"/></svg></div><div class="skill-card-primary"><div class="skill-card-name-row"><span class="skill-card-name">${escapeHtml(row.name || row.id)}</span></div><p class="skill-card-desc" title="${escapeAttr(row.description || '暂无介绍')}">${escapeHtml(row.description || '暂无介绍')}</p></div><button class="capability-circle-btn" type="button" disabled aria-label="${escapeAttr(row.name || row.id)}：暂不支持修改" title="暂不支持修改"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-keyline-icon="check"><path d="M5 12L9.66667 17L19 7"/></svg></button></article>`).join('') || '<p>暂无工具</p>';
    } catch (error) {
      if (token === version) target.textContent = `工具目录读取失败：${error.message || error}`;
    }
  }
  return { render, reset() { version++; } };
})();
