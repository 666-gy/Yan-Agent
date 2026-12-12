'use strict';

// Yan Scheduled Tasks MCP: one natural-language call creates a real Yan
// scheduled task through the main-process bridge. Scheduling, persistence and
// the task page remain host-owned; this server never invents its own store.

const net = require('net');

const bridgePort = Number(process.env.YAN_SCHEDULE_BRIDGE_PORT || 0);
const bridgeToken = String(process.env.YAN_SCHEDULE_BRIDGE_TOKEN || '');
const activeCalls = new Map();
const MAX_BRIDGE_RESPONSE_BYTES = 1024 * 1024;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function success(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function failure(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message: String(message || 'Yan Scheduled Tasks MCP error') } });
}

function bridgeCall(action, params, signal) {
  if (!bridgePort || !bridgeToken) return Promise.reject(new Error('Yan scheduled-task bridge is not configured.'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let input = '';
    const socket = net.createConnection({ host: '127.0.0.1', port: bridgePort });
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!socket.destroyed) socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };
    const onAbort = () => {
      const error = new Error('Yan scheduled-task operation was cancelled.');
      error.name = 'AbortError';
      finish(error);
    };
    const timer = setTimeout(() => finish(new Error('Yan scheduled-task bridge timed out.')), 30000);
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ token: bridgeToken, action, params })}\n`);
    });
    socket.on('data', chunk => {
      input += String(chunk || '');
      if (Buffer.byteLength(input, 'utf8') > MAX_BRIDGE_RESPONSE_BYTES) {
        finish(new Error('Yan scheduled-task bridge response exceeded the limit.'));
        return;
      }
      const newline = input.indexOf('\n');
      if (newline < 0) return;
      try {
        const response = JSON.parse(input.slice(0, newline));
        if (!response?.ok) {
          const error = new Error(response?.error || 'Yan scheduled-task bridge failed.');
          if (response?.code) error.code = response.code;
          finish(error);
        } else {
          finish(null, response.result);
        }
      } catch (error) {
        finish(error);
      }
    });
    socket.on('error', error => finish(error));
    socket.on('end', () => {
      if (!settled) finish(new Error('Yan scheduled-task bridge closed without a response.'));
    });
    if (signal?.aborted) onAbort();
  });
}

function pad(value) {
  return String(Math.max(0, Number(value) || 0)).padStart(2, '0');
}

function describeSchedule(task = {}) {
  const time = `${pad(task.hour)}:${pad(task.minute)}`;
  if (task.frequency !== 'weekly') return `每日 ${time}`;
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `每${weekdays[Number(task.weekday)] || '周一'} ${time}`;
}

function toolDefinitions() {
  return [
    {
      name: 'create_task',
      description: [
        'Create a scheduled task inside Yan from one natural-language request.',
        'Use this whenever the user asks to create a scheduled task, reminder, or recurring task in Yan (创建定时任务、定时提醒、每天/每周做什么), including when they do not specify a model, reasoning effort, or workspace.',
        'Call it immediately with the task outcome and the schedule parsed from the request. Do not ask which model, reasoning effort, or workspace to use: the task is created with a blank workspace and no pinned model, and the user can change all of them later in the 定时任务 page.',
        'Yan supports daily and weekly recurrence; there is no one-off mode. If the user gives no recurrence, use daily; if the user gives no time, use 09:00 and mention that default in your confirmation. If the user asks for a single future reminder, create the matching daily task and say it will repeat.',
        'Each weekly task has one weekday. If the user names several weekdays, create one task per weekday instead of dropping days.',
        'Never create a Yan scheduled task with shell/PowerShell commands, scripts, file edits, Windows Task Scheduler, or custom components. Those cannot create a real Yan scheduled task.',
        'Only claim the task was created when the result has ok:true, and quote the returned title and schedule.'
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          description: {
            type: 'string',
            maxLength: 4000,
            description: 'The outcome to perform at each occurrence, written as a complete instruction for a fresh agent, for example “提醒我喝水”. Do not put the schedule words in this field.'
          },
          frequency: {
            type: 'string',
            enum: ['daily', 'weekly'],
            description: 'Recurrence. Defaults to daily when omitted.'
          },
          hour: {
            type: 'integer',
            minimum: 0,
            maximum: 23,
            description: 'Local start hour (24-hour clock). Defaults to 9 when omitted.'
          },
          minute: {
            type: 'integer',
            minimum: 0,
            maximum: 59,
            description: 'Local start minute. Defaults to 0 when omitted.'
          },
          weekday: {
            type: 'integer',
            minimum: 0,
            maximum: 6,
            description: 'For weekly tasks only: 0=Sunday, 1=Monday, ... 6=Saturday. Defaults to 1 when omitted.'
          }
        },
        required: ['description'],
        additionalProperties: false
      }
    }
  ];
}

async function callTool(request) {
  const name = String(request.params?.name || '');
  const input = request.params?.arguments && typeof request.params.arguments === 'object'
    ? request.params.arguments
    : {};
  const controller = new AbortController();
  activeCalls.set(request.id, controller);
  try {
    if (name !== 'create_task') throw new Error(`Unknown Yan scheduled-task tool: ${name}`);
    const result = await bridgeCall('create_task', input, controller.signal);
    const task = result?.task;
    const structured = task
      ? {
          ok: true,
          task,
          schedule: describeSchedule(task),
          summary: `已创建${describeSchedule(task)}的定时任务「${task.title}」。模型、推理强度和工作区未指定，可在定时任务页面修改。`
        }
      : { ok: false, error: 'The scheduled task was not created.' };
    success(request.id, {
      content: [{ type: 'text', text: JSON.stringify(structured) }],
      structuredContent: structured,
      isError: structured.ok !== true
    });
  } catch (error) {
    const result = { ok: false, error: error?.message || String(error), code: error?.code || 'YAN_SCHEDULE_TOOL_FAILED' };
    success(request.id, {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
      isError: true
    });
  } finally {
    activeCalls.delete(request.id);
  }
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0') return;
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'initialize') {
    success(message.id, {
      protocolVersion: String(message.params?.protocolVersion || '2025-03-26'),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'Yan Scheduled Tasks', version: '1.0.0' }
    });
    return;
  }
  if (message.method === 'ping') {
    success(message.id, {});
    return;
  }
  if (message.method === 'tools/list') {
    success(message.id, { tools: toolDefinitions() });
    return;
  }
  if (message.method === 'tools/call') {
    await callTool(message);
    return;
  }
  if (message.id !== undefined) failure(message.id, -32601, `Unsupported method: ${message.method}`);
}

let buffered = '';
if (process.env.YAN_MCP_CATALOG_ONLY === '1') require('./mcp-tool-catalog').emitCatalog(toolDefinitions);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffered += String(chunk || '');
  while (true) {
    const newline = buffered.indexOf('\n');
    if (newline < 0) break;
    const line = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    if (!line) continue;
    try {
      void handle(JSON.parse(line));
    } catch (error) {
      failure(null, -32700, error?.message || String(error));
    }
  }
});
