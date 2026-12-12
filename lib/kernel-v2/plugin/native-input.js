import { createHmac, randomBytes } from 'node:crypto';
import native from '../../native-media.js';
// The installed AI SDK predates the native audio/video Responses parts. Carry
// only admitted file IDs across serialization; never interpret paths in text.
const key = randomBytes(32);
const chatFiles = new Map(); // bounded descriptors, not buffers or arbitrary prompt paths
const marker = '[Yan native attachment] ';
const unavailable = 'Original media was not supplied. Use the local attachment reference if needed; do not claim to have seen or heard it.';
const sign = (scope, session, kind, id) => createHmac('sha256', key).update(JSON.stringify([scope, session, kind, id])).digest('hex');
function providerConfig(providerID) { return JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}').providers?.[providerID]; }
export async function projectMedia(event, provider = providerConfig(event.model.providerID)) {
  const inputs = provider?.models?.[event.model.id]?.capabilities?.input;
  if (!inputs?.some(k => k === 'audio' || k === 'video')) return;
  const scope = native.scopeFor(event.model.providerID, event.model.id, provider.settings);
  let remaining = native.CHAT_BYTES;
  for (const msg of [...event.messages].reverse()) {
    if (msg.role !== 'user' || !Array.isArray(msg.metadata?.yanNativeMedia)) continue;
    for (const f of msg.metadata.yanNativeMedia) {
      if (f.scope === scope && inputs.includes('audio') && f.kind === 'audio' && f.digest && f.bytes <= remaining && ['audio/wav','audio/mpeg'].includes(f.mime)) {
        remaining -= f.bytes;
        const tag = sign(scope,event.sessionID,'chat-audio',f.digest);
        chatFiles.delete(tag); chatFiles.set(tag,f);
        if (chatFiles.size > 256) chatFiles.delete(chatFiles.keys().next().value);
        msg.content.push({type:'text', text:marker + 'chat-audio ' + f.digest + ' ' + tag});
      }
      if (f.scope === scope && f.expires > Date.now() && inputs.includes(f.kind) && /^file-[\w-]+$/.test(f.id)) {
        msg.content.push({ type:'text', text: marker + [f.kind, f.id, sign(scope, event.sessionID, f.kind, f.id)].join(' ') });
      }
    }
  }
}
const mediaError = (error, pointers) => {
  const text = `${error?.code || ''} ${error?.message || ''} ${error?.param || ''}`;
  return /\b(input_audio|input_video_reference|video_read|audio_too_large|invalid_audio|invalid_video|unsupported_file|file_expired|file_not_found)\b/i.test(text)
    || /(?:audio|video|media file).*(?:unsupported|not supported|too (?:large|long)|invalid)|(?:unsupported|invalid|does not support).*(?:audio|video)/i.test(text)
    || pointers.some(p => error?.param === p || error?.param?.startsWith(p + '.'));
};
export function mediaFetch(fetchImpl, providerID, provider) {
  if (!provider?.settings?.baseURL || !Object.values(provider.models || {}).some(m => m.capabilities?.input?.some(k => k === 'audio' || k === 'video'))) return fetchImpl;
  const expected = native.siblingURL(provider.settings.baseURL, 'responses');
  const chat = native.siblingURL(provider.settings.baseURL, 'chat/completions');
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === chat.origin && url.pathname === chat.pathname && typeof init?.body === 'string' && init.body.includes(marker)) {
      const body = JSON.parse(init.body), parts = [], pointers = [], headers = new Headers(init.headers);
      const scope = native.scopeFor(providerID,body.model,provider.settings), session = headers.get('x-opencode-session-id');
      let changed = false;
      for (const [i,m] of (body.messages || []).entries()) if (m.role === 'user' && Array.isArray(m.content)) {
        for (const [j,p] of m.content.entries()) {
          if (p.type !== 'text' || !p.text.startsWith(marker)) continue;
          const [kind, digest, tag] = p.text.slice(marker.length).split(' ');
          if (kind !== 'chat-audio' || !session || tag !== sign(scope,session,kind,digest)) continue;
          changed = true;
          const f = chatFiles.get(tag), data = f && await native.readBounded(f.path,f.bytes).catch(()=>null);
          if (!data || native.digest(data) !== digest) { m.content[j] = {type:'text',text:unavailable}; continue; }
          m.content[j] = {type:'input_audio',input_audio:{data:data.toString('base64'),format:f.mime === 'audio/wav' ? 'wav' : 'mp3'}};
          parts.push([m,j]); pointers.push(`messages[${i}].content[${j}]`);
        }
      }
      if (!changed) return fetchImpl(input,init);
      headers.delete('content-length');
      const send = () => fetchImpl(input,{...init,headers,body:JSON.stringify(body)});
      const res = await send();
      if (!parts.length || ![400,413,415,422].includes(res.status)) return res;
      let error; try { error = (await res.clone().json()).error; } catch { return res; }
      if (!mediaError(error,pointers)) return res;
      await res.body?.cancel();
      for (const [m,j] of parts) m.content[j] = {type:'text',text:unavailable};
      return send();
    }
    if (url.origin !== expected.origin || url.pathname !== expected.pathname || typeof init?.body !== 'string' || !init.body.includes(marker)) return fetchImpl(input, init);
    const body = JSON.parse(init.body), scope = native.scopeFor(providerID, body.model, provider.settings);
    const headers = new Headers(init.headers); headers.delete('content-length');
    const session = headers.get('x-opencode-session-id'), pointers = [], replacements = [];
    let video = false;
    for (const [i,m] of (body.input || []).entries()) {
      if (m.role !== 'user' || !Array.isArray(m.content)) continue;
      for (const [j,p] of m.content.entries()) {
        if (p.type !== 'input_text' || !p.text.startsWith(marker)) continue;
        const [kind,id,sig] = p.text.slice(marker.length).split(' ');
        if (!session || !['audio','video'].includes(kind) || !/^file-[\w-]+$/.test(id) || sig !== sign(scope,session,kind,id)) continue;
        video ||= kind === 'video'; pointers.push(`input[${i}].content[${j}]`); replacements.push({ m,j,kind,id,pointer:`input[${i}].content[${j}]` });
        m.content[j] = kind === 'audio' ? { type:'input_audio', file_id:id } : { type:'input_video_reference', execution:'server', file_id:id };
      }
    }
    if (!replacements.length) return fetchImpl(input, init);
    const beforeTools = body.tools;
    if (video && !beforeTools?.some(t => t.type === 'video_read')) {
      pointers.push(`tools[${beforeTools?.length || 0}]`);
      body.tools = [...(beforeTools || []), { type:'video_read', execution:'server' }];
    }
    const send = () => fetchImpl(input, { ...init, headers, body:JSON.stringify(body) });
    let active = replacements;
    // At most two downgrades (audio/video). Preserve a working modality when
    // an endpoint explicitly rejects the other; never retry a started stream.
    for (;;) {
      const res = await send();
      if (!active.length || ![400,404,413,415,422].includes(res.status)) return res;
      let error; try { error = (await res.clone().json()).error; } catch { return res; }
      if (!mediaError(error,pointers)) return res;
      const param = String(error?.param || ''), detail = `${error?.code || ''} ${error?.message || ''}`;
      const exact = active.filter(f => param === f.pointer || param.startsWith(f.pointer + '.') || detail.includes(f.id));
      const kind = /video/i.test(detail) || param === `tools[${beforeTools?.length || 0}]` ? 'video' : /audio/i.test(detail) ? 'audio' : '';
      const matched = exact.length ? exact : active.filter(f => f.kind === kind);
      const rejectedKinds = new Set((matched.length ? matched : active).map(f => f.kind));
      await res.body?.cancel();
      for (const {m,j,kind} of active) if (rejectedKinds.has(kind)) m.content[j] = {type:'input_text',text:unavailable};
      active = active.filter(f => !rejectedKinds.has(f.kind));
      if (!active.some(f => f.kind === 'video')) body.tools = beforeTools;
    }
  };
}
export function mediaSdkOptions(event) {
  const id = event.model.providerID, provider = providerConfig(id);
  return { ...event.options, name:id, fetch:mediaFetch(event.options.fetch || globalThis.fetch, id, provider) };
}
