'use strict';

const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const network = require('../shell-network');

const quote = value => '"' + String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';

async function launchPacket(args, runtime) {
  const helper = args[runtime.managedHelper];
  const invocation = helper || runtime.buildShellInvocation(args.shell || runtime.resolveBashShell(), args.command);
  const line = [quote(invocation.file), ...invocation.args.map(value => invocation.windowsVerbatimArguments ? value : quote(value))].join(' ');
  if (!helper) await network.refreshProxy();
  const env = helper ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }
    : { ...network.shellEnvironment(), TERM: 'dumb' };
  if (!helper) {
    const shellPath = runtime.shellPathWithRipgrep(env);
    for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key];
    env.PATH = shellPath;
  }
  const block = Object.keys(env).filter(key => env[key] !== undefined && !/^(YAN_.*(?:BRIDGE|TOKEN|PASSWORD)|YAN_BASH_|YAN_SHELL_(?:AUTONOMY|RISK_GATE)|OPENCODE_PASSWORD)/i.test(key))
    .sort((a, b) => a.toUpperCase().localeCompare(b.toUpperCase(), 'en'))
    .map(key => key + '=' + env[key]).join('\0') + '\0\0';
  return Buffer.concat([invocation.file, line, args.supervisorName || '', block].flatMap(field => {
    const bytes = Buffer.from(field);
    const length = Buffer.alloc(4);
    length.writeInt32LE(bytes.length);
    return [length, bytes];
  }));
}

async function executeBackgroundShell(operations, args) {
  args.signal.throwIfAborted();
  const runtime = await import('../kernel-bash-tool.mjs');
  const packet = await launchPacket(args, runtime);
  const client = await operations.client();
  const location = { directory: operations.directory };
  const nonce = randomUUID();
  let socket, admitted = false, sent = false, stopped = false, resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const send = () => {
    if (!admitted || !socket || sent || stopped) return;
    sent = true;
    socket.write(packet);
  };
  const server = net.createServer(connection => {
    if (socket || stopped) { connection.destroy(); return; }
    socket = connection;
    socket.on('error', () => {});
    socket.once('close', resolveClosed);
    server.close();
    send();
  });
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (server.listening) server.close();
    if (sent && !socket.destroyed) socket.write(Buffer.from([1]));
    else socket?.destroy();
  };

  const timeoutMs = runtime.resolveBashTimeout(args.timeout);
  let output = '', truncated = false, cursor = 0, request;
  const snapshot = () => ({ output, truncated, timeoutMs });
  const read = async () => {
    const cap = runtime.BASH_MAX_CAPTURE_BYTES;
    const pageAt = async (offset, limit) => (await client.shell.output({ ...request, cursor: offset, limit },
      { signal: AbortSignal.timeout(15000) })).data;
    let page = await pageAt(cursor, 65536);
    if (page.size - cursor > cap) {
      truncated = true;
      output = '';
      page = await pageAt(page.size - cap, cap);
    }
    if (page.cursor > cursor) {
      cursor = page.cursor;
      const buffer = Buffer.from(output + page.output);
      truncated ||= buffer.length > cap;
      let start = Math.max(0, buffer.length - cap);
      while ((buffer[start] & 0xc0) === 0x80) start++;
      output = buffer.toString('utf8', start);
      args.onOutput?.();
    }
    return cursor >= page.size;
  };

  try {
    args.signal.throwIfAborted();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen('\\\\.\\pipe\\yan-oc-shell-' + nonce, resolve);
    });
    args.signal.addEventListener('abort', stop, { once: true });
    args.signal.throwIfAborted();
    // Only release the command to the supervisor after OC acknowledges creation.
    // Ambiguous HTTP submission can never launch the user command a second time.
    let info = (await client.shell.create({ location, cwd: path.resolve(args.cwd || process.cwd()), command: nonce,
      timeout: 0, metadata: { command: args.command } }, { signal: AbortSignal.timeout(30000) })).data;
    request = { location, id: info.id };
    if (path.basename(info.shell).toLowerCase() !== 'yan-shell-job.exe') throw new Error('OC did not select the Windows shell supervisor');
    admitted = true;
    send();
    args.onControl?.({ pid: info.pid, snapshot, nativeId: info.id });
    while (true) {
      info = (await client.shell.get(request, { signal: AbortSignal.timeout(15000) })).data;
      const caughtUp = await read();
      if (info.status !== 'running' && caughtUp) break;
      await delay(caughtUp ? 150 : 0);
    }
    if (args.signal.aborted) args.signal.throwIfAborted();
    return { ...snapshot(), exit: info.exit ?? null, signal: info.signal ?? null, timedOut: info.status === 'timeout' };
  } finally {
    stop();
    if (sent) await closed;
    args.signal.removeEventListener('abort', stop);
    if (request) await client.shell.remove(request, { signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
}

module.exports = { executeBackgroundShell };
