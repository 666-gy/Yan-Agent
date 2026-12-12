import deliveryContract from '../../delivery-contract.js';
import { isDeepStrictEqual } from 'node:util';

const rule = 'Code-Mode 已开启。遵从用户对调用方式的要求。选工具前先定本段目标、动作顺序、成功条件和需要重新判断的位置。' +
  '已知的多步流程主动用 yan_code_mode，在同一次响应提交 JS。依赖步骤逐个 await，能用实测值判断的分支在脚本里走完。' +
  '遇首个偏差、缺少前提、用户介入或需要看图判断时返回证据。可用 {checkpoint,expected,actual} 报告检查点。' +
  '通过就返回必要读数。简单单步优先直调。需要新 MCP 清单时可在本段末尾连接，下一轮使用新工具。每段最多 16 次调用。' +
  '把含反斜杠的源码、正则或 Windows 路径嵌进 JS 模板时，原样文本用 String.raw 标签和实际换行。';

const mutationTools = new Set(['write', 'edit', 'patch', 'apply_patch']);
const isBrowser = name => name.startsWith('yan_browser_') && name !== 'yan_browser_connect';

// This record is a script's observation. Its data stays in the tool result.
function readCheckpoint(part) {
  if (part.name !== 'yan_code_mode' || part.result?.type === 'error' ||
      !part.metadata?.yanCodeModeSteps?.some(step => step.status === 'completed' && !mutationTools.has(step.name))) return;
  const { result } = part;
  let value = result.type === 'content' ? result.value.find(item => item.type === 'text')?.text : result.value;
  if (typeof value === 'string') {
    if (value.length > 32768 || !value.trimStart().startsWith('{')) return;
    try { value = JSON.parse(value); } catch { return; }
  }
  if (typeof value?.checkpoint === 'string' && value.checkpoint.trim() &&
      Object.hasOwn(value, 'expected') && Object.hasOwn(value, 'actual')) return value;
}

function failureNote(part) {
  const step = part.metadata?.yanCodeModeSteps?.find(s => s.status === 'error' || s.status === 'interrupted');
  const name = step?.name || part.name;
  const message = part.result?.value?.error?.message || '';
  if (name === 'bash' && /SyntaxError: Invalid regular expression/.test(message)) {
    return '内层脚本的正则解析失败。核对实际送入 shell 的命令和原始 JS；普通模板会先解释反斜杠。原样传递的 heredoc 可用 String.raw 标签和实际换行。';
  }
  if (isBrowser(name) && message.includes('BROWSER_USER_ACTIVE')) {
    return '用户正在操作浏览器。保留已经生效的动作，等用户结束操作后重新观察页面。';
  }
  if (isBrowser(name) && message.includes('BROWSER_USER_CHANGED_PAGE')) {
    return '用户改变了页面。重新观察当前页面和元素引用，再决定原来的操作是否仍然适用。';
  }
  return '工具未完成 ' + name + '。按工具回执调整下一段，保留已经生效的动作。';
}

function receiptNote(results, calls, task, state, tools) {
  const steps = results.flatMap(part => part.name === 'yan_code_mode' ? part.metadata?.yanCodeModeSteps || [] : [{
    name: part.name, status: part.result?.type === 'error' ? 'error' : 'completed',
    acceptance: calls.get(part.id)?.input?.purpose === 'frontend_acceptance'
  }]);
  const completed = steps.filter(step => step.status === 'completed');
  const changed = completed.some(step => mutationTools.has(step.name));
  const firstChange = changed && !state.changed;
  state.changed ||= changed;
  state.verifying ||= completed.some(step => isBrowser(step.name) && step.acceptance);

  const checkpoints = results.map(readCheckpoint).filter(Boolean);
  const singleInteraction = results.length === 1 && results[0].name === 'yan_code_mode' && steps.length === 1 &&
    steps[0].acceptance && steps[0].status === 'completed' && !checkpoints.length &&
    /^(?:yan_browser_open_builtin_browser|yan_browser_browser_(?:observe|click|fill|select|check|press))$/.test(steps[0].name) &&
    results[0].result?.type === 'text';
  const repeatedSingle = state.singleInteraction && singleInteraction;
  state.singleInteraction = singleInteraction;

  const deviation = checkpoints.find(c => !isDeepStrictEqual(c.expected, c.actual));
  if (deviation) state.pending = deviation;
  const failed = results.find(part => part.result?.type === 'error');
  if (failed) return failureNote(failed);
  if (deviation) {
    return '脚本报告了检查点偏差。按回执里的预期和实测值定位原因。修复方法确定后，把定点修改和原路径复验编进同一个 Js，继续检查剩余条件。';
  }
  if (state.pending && checkpoints.some(c => c.checkpoint === state.pending.checkpoint &&
      isDeepStrictEqual(c.expected, state.pending.expected))) {
    state.pending = null;
    return '';
  }
  const connected = completed.some(step => step.name === 'yan_browser_connect');
  // In a resumed session the browser may already be connected when acceptance starts.
  const openedForAcceptance = completed.length === 1 && completed[0].name === 'yan_browser_open_builtin_browser' &&
    completed[0].acceptance && !state.browserGuided;
  if ((connected || openedForAcceptance) && !task.skipBrowser && Object.keys(tools).some(isBrowser) &&
      (task.verify || task.contract?.artifact === 'frontend' || task.contract?.artifact === 'full-stack' || state.verifying)) {
    state.browserGuided = true;
    return '浏览器工具已就绪。先按验收条件排好操作和断言，在同一个 Js 里按需取新引用、操作、读值。' +
      '在首个偏差处返回，全部通过时带回读数及所需截图。' + acceptanceNote(task);
  }
  if (changed && state.pending) {
    state.pending = null;
    return '文件已变更。对照本段证据，若还缺少原检查点的实测，重跑受影响的路径。' + acceptanceNote(task);
  }
  if (firstChange && !checkpoints.length && (task.verify || task.contract?.acceptance || state.skillRead)) {
    return '文件已变更。若仍有待验证的条件，将静态检查与已确定的后续操作串起来。' + acceptanceNote(task);
  }
  if (!state.skillRead && completed.some(step => step.name === 'yan_skills_read_skill' || step.name === 'yan_skills_read_skill_resource')) {
    state.skillRead = true;
    if (task.implement || task.verify || (task.contract?.artifact && task.contract.artifact !== 'answer')) {
      return '已收到技能说明。用它确定下一段的目标，将能预先安排的操作和检查放在同一个 Js。';
    }
  }
  if (repeatedSingle && !state.fragmentHint && !task.skipBrowser) {
    state.fragmentHint = true;
    return '刚才连续两段各执行了一个浏览器动作。若下一步操作和预期已知，把剩余操作、读数和断言一起执行。需要看图或重新判断时再返回。';
  }
  return '';
}

function acceptanceNote(task) {
  const text = task.contract?.acceptance?.replace(/\s+/gu, ' ').trim() || '';
  const acceptance = text.length > 260 ? text.slice(0, 259) + '…' : text;
  return acceptance ? ' 当前应用协议的验收条件 ' + JSON.stringify(acceptance) + '。' : '';
}

// Project notes after the complete tool-result group. Rebuilding the same
// short notes at the same boundaries keeps older request prefixes reusable.
// No extra prompt admission, model request, persisted user turn or process state.
export function applyCodeModeWorkflow(event) {
  if (!event.tools?.yan_code_mode || Object.keys(event.tools).length === 1) return;
  if (!event.system.some(part => part.text === rule)) event.system.push({ type: 'text', text: rule });
  if (!Array.isArray(event.messages)) return;
  const messages = event.messages.filter(message => !message.metadata?.yanCodeModeGuidance);
  // Synthetic instructions, skills and provider media can also have role user.
  // Prefer the adapter's admission marker when available.
  const admission = messages.findLastIndex(message => message.role === 'user' && message.metadata?.yanCodeModeTask);
  const start = admission >= 0 ? admission : messages.findLastIndex(message => message.role === 'user' && message.id);
  if (start < 0) return;
  const task = { ...messages[start].metadata?.yanCodeModeTask };
  const state = { changed: false, skillRead: false, verifying: false, pending: null,
    browserGuided: false, singleInteraction: false, fragmentHint: false };
  const calls = new Map();
  const projected = messages.slice(0, start + 1);
  for (let index = start + 1; index < messages.length; index++) {
    const message = messages[index];
    projected.push(message);
    if (message.role === 'assistant') {
      calls.clear();
      for (const part of message.content) {
        if (part.type === 'tool-call') calls.set(part.id, part);
        if (part.type === 'text' && part.text.includes('<yan-delivery-contract>')) {
          const update = deliveryContract.parseText(part.text);
          if (update) task.contract = { ...task.contract, ...update };
        }
      }
      continue;
    }
    if (message.role !== 'tool') continue;
    const results = [...message.content];
    while (messages[index + 1]?.role === 'tool') {
      const next = messages[++index];
      projected.push(next);
      results.push(...next.content);
    }
    const matched = results.filter(part => part.type === 'tool-result' && calls.get(part.id)?.name === part.name);
    const note = receiptNote(matched, calls, task, state, event.tools);
    if (note) projected.push({ role: 'user', metadata: { yanCodeModeGuidance: true },
      content: [{ type: 'text', text: '[Yan Code-Mode 工作流] ' + note }] });
  }
  if (projected.length !== messages.length || messages.length !== event.messages.length) event.messages = projected;
}
