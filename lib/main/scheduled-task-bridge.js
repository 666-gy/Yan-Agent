'use strict';

// Local JSON-RPC bridge for the bundled yan_schedule MCP server. The store
// stays owned by the main process, so agent-created tasks use the same
// validation, persistence and scheduler refresh as the scheduled-task dialog.

const net = require('net');

const MAX_REQUEST_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

function createScheduledTaskBridge({ store, token, onChange, logger = console }) {
  let server = null;
  let port = 0;

  function createTask(input = {}) {
    const description = String(input.description || '').replace(/\r\n?/g, '\n').trim();
    if (!description) {
      const error = new Error('任务说明不能为空');
      error.code = 'DESCRIPTION_REQUIRED';
      throw error;
    }
    if (description.length > 4000) {
      const error = new Error('任务说明不能超过 4000 个字符');
      error.code = 'DESCRIPTION_TOO_LONG';
      throw error;
    }
    // Model, reasoning effort and workspace stay at their configurable
    // defaults: the user can change them later in the scheduled-task page.
    const task = store.create({
      description,
      workspace: '',
      newTaskEachRun: true,
      frequency: input.frequency,
      weekday: input.weekday,
      hour: input.hour,
      minute: input.minute,
      effort: 'medium',
      status: 'active'
    });
    try {
      onChange?.(task);
    } catch (error) {
      logger.warn?.(`[scheduled-tasks] change notification failed: ${error?.message || error}`);
    }
    return task;
  }

  function dispatch(request) {
    if (!request || typeof request !== 'object') {
      return { ok: false, error: 'Invalid scheduled-task request.', code: 'INVALID_REQUEST' };
    }
    if (String(request.token || '') !== String(token || '')) {
      return { ok: false, error: 'Unauthorized scheduled-task request.', code: 'UNAUTHORIZED' };
    }
    const action = String(request.action || '');
    const params = request.params && typeof request.params === 'object' ? request.params : {};
    try {
      if (action === 'create_task') return { ok: true, result: { task: createTask(params) } };
      return { ok: false, error: `Unsupported scheduled-task action: ${action || '(empty)'}`, code: 'UNKNOWN_ACTION' };
    } catch (error) {
      return { ok: false, error: error?.message || String(error), code: error?.code || 'SCHEDULED_TASK_FAILED' };
    }
  }

  function start() {
    if (server) return Promise.resolve({ port, token });
    return new Promise((resolve, reject) => {
      const next = net.createServer(socket => {
        socket.setEncoding('utf8');
        let input = '';
        let settled = false;
        const finish = payload => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!socket.destroyed && socket.writable) socket.end(`${JSON.stringify(payload)}\n`);
        };
        const timer = setTimeout(() => finish({
          ok: false,
          error: 'Scheduled-task bridge timed out.',
          code: 'TIMEOUT'
        }), REQUEST_TIMEOUT_MS);
        timer.unref?.();
        socket.on('data', chunk => {
          input += String(chunk || '');
          if (Buffer.byteLength(input, 'utf8') > MAX_REQUEST_BYTES) {
            finish({ ok: false, error: 'Scheduled-task request exceeded the limit.', code: 'REQUEST_TOO_LARGE' });
            return;
          }
          const newline = input.indexOf('\n');
          if (newline < 0) return;
          let request;
          try {
            request = JSON.parse(input.slice(0, newline));
          } catch {
            finish({ ok: false, error: 'Malformed scheduled-task request.', code: 'INVALID_JSON' });
            return;
          }
          finish(dispatch(request));
        });
        socket.on('error', () => clearTimeout(timer));
        socket.on('end', () => clearTimeout(timer));
      });
      next.once('error', reject);
      next.listen(0, '127.0.0.1', () => {
        next.removeListener('error', reject);
        next.on('error', error => logger.warn?.(`[scheduled-tasks] bridge error: ${error?.message || error}`));
        server = next;
        const address = next.address();
        port = typeof address === 'object' && address ? Number(address.port) : 0;
        resolve({ port, token });
      });
    });
  }

  function stop() {
    if (!server) return;
    const closing = server;
    server = null;
    port = 0;
    closing.close(() => {});
  }

  return { start, stop, getPort: () => port, dispatch };
}

module.exports = { createScheduledTaskBridge };
