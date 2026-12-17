/**
 * Local proxy in front of a real OpenAI-compatible model server for the smoke run (NVIDIA NIM,
 * LISA, any other profile of lib/providers.mjs).
 *
 * The extension is configured with this proxy as its base URL. The proxy adds the real key (read
 * from the environment by the profile) to every request on the way out, so the key never enters
 * the extension's settings, the temp browser profile or a screenshot: the extension only holds a
 * placeholder. The request path is forwarded unchanged, so the extension builds the same URLs it
 * builds for the real server (a base URL of <proxy>/api gives <proxy>/api/chat/completions).
 *
 * It also records every chat completions call in the same shape as the Ollama proxy (see
 * callRecord.mjs), so the report counts model calls and tokens the same way in every mode. OpenAI's `usage` and `finish_reason` are mapped onto Ollama's names for that record.
 */
import http from 'node:http';
import { buildCallRecord } from '../../mcp/callRecord.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

/** The placeholder key the extension is given. The proxy replaces it with the real one. */
export const PLACEHOLDER_KEY = 'local-proxy-placeholder-key';

/** An OpenAI /chat/completions answer in the shape callRecord reads (Ollama's field names). */
export function asCallRecordReply(body) {
  if (!body || typeof body !== 'object') return {};
  if (body.error) return { error: typeof body.error === 'string' ? body.error : (body.error.message || JSON.stringify(body.error)) };
  const choice = body.choices?.[0] || {};
  const message = choice.message || {};
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  // The record's `content` is what the model said; a tool call is said as its name and arguments.
  const said = message.content || toolCalls.map((call) => `${call.function?.name}(${call.function?.arguments || ''})`).join(' ');
  return {
    message: { content: said || '' },
    prompt_eval_count: body.usage?.prompt_tokens ?? null,
    eval_count: body.usage?.completion_tokens ?? null,
    done_reason: choice.finish_reason ?? null
  };
}

/** An OpenAI SSE stream collapsed into the callRecord shape. */
export function collapseOpenAISseResponse(text) {
  let content = '';
  const toolCallsByIndex = new Map();
  let finishReason = null;
  let usage = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine.startsWith('data:')) continue;
    const payload = rawLine.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { continue; }
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.error) {
      return { error: typeof chunk.error === 'string' ? chunk.error : (chunk.error.message || JSON.stringify(chunk.error)) };
    }
    if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice || typeof choice !== 'object') continue;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta || typeof delta !== 'object') continue;
    if (typeof delta.content === 'string') content += delta.content;
    if (Array.isArray(delta.tool_calls)) {
      for (let i = 0; i < delta.tool_calls.length; i += 1) {
        const tc = delta.tool_calls[i];
        if (!tc || typeof tc !== 'object') continue;
        const idx = typeof tc.index === 'number' ? tc.index : i;
        let entry = toolCallsByIndex.get(idx);
        if (!entry) {
          entry = { id: '', type: tc.type || 'function', function: { name: '', arguments: '' } };
          toolCallsByIndex.set(idx, entry);
        }
        if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
        if (typeof tc.type === 'string' && tc.type) entry.type = tc.type;
        if (tc.function && typeof tc.function === 'object') {
          if (typeof tc.function.name === 'string') entry.function.name += tc.function.name;
          if (typeof tc.function.arguments === 'string') entry.function.arguments += tc.function.arguments;
        }
      }
    }
  }
  const toolCalls = Array.from(toolCallsByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc);
  const message = { content };
  if (toolCalls.length) message.tool_calls = toolCalls;
  const payload = {
    choices: [{
      message,
      finish_reason: finishReason
    }]
  };
  if (usage) payload.usage = usage;
  return asCallRecordReply(payload);
}

/** A chat call, whatever mount path the server uses (/v1/chat/completions, /api/chat/completions). */
function isChatCall(url) {
  return /\/chat\/completions(\?|$)/.test(url || '');
}

/**
 * Starts the proxy. `target` is the server's origin (its paths come from the extension's
 * requests), `apiKey` the real key, `label` names the server in errors.
 */
export function startKeyProxy({ host = '127.0.0.1', port = 11_435, target, apiKey, label = 'model server', onCall = () => {} } = {}) {
  if (!target) throw new Error(`startKeyProxy needs the ${label} address`);
  if (!apiKey) throw new Error(`startKeyProxy needs the ${label} API key`);
  const upstreamBase = target.replace(/\/+$/, '');
  const calls = [];

  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS).end();
        return;
      }

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const reqBody = Buffer.concat(chunks);

      // Abort the upstream call when the extension gives up (Pause or Stop abort the fetch).
      const upstreamAbort = new AbortController();
      res.on('close', () => { if (!res.writableEnded) upstreamAbort.abort(); });

      const startedAt = Date.now();
      let upstream;
      try {
        const headers = {
          Accept: req.headers['accept'] || 'application/json',
          Authorization: `Bearer ${apiKey}`
        };
        if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
        upstream = await fetch(upstreamBase + req.url, {
          method: req.method,
          headers,
          body: reqBody.length ? reqBody : undefined,
          signal: upstreamAbort.signal
        });
      } catch (error) {
        if (!res.writableEnded) {
          res.writeHead(502, { 'Content-Type': 'text/plain', ...CORS }).end(`proxy error (${label}): ${error.message}`);
        }
        return;
      }

      const contentType = upstream.headers.get('content-type') || 'application/json';
      const retryAfter = upstream.headers.get('retry-after');
      const retryAfterMs = upstream.headers.get('retry-after-ms');
      const responseHeaders = {
        'Content-Type': contentType,
        ...CORS
      };
      if (retryAfter) responseHeaders['Retry-After'] = retryAfter;
      if (retryAfterMs) responseHeaders['Retry-After-Ms'] = retryAfterMs;
      res.writeHead(upstream.status, responseHeaders);

      const respChunks = [];
      if (upstream.body) {
        try {
          for await (const chunk of upstream.body) {
            const buf = Buffer.from(chunk);
            respChunks.push(buf);
            if (!res.writableEnded) res.write(buf);
          }
        } catch (error) {
          if (!res.writableEnded && !upstreamAbort.signal.aborted) {
            res.destroy(error);
            return;
          }
        }
      }
      if (!res.writableEnded) res.end();
      const respBody = Buffer.concat(respChunks);

      if (isChatCall(req.url)) {
        let sent = {};
        let got;
        const respText = respBody.toString('utf8');
        const ct = contentType.toLowerCase();
        try { sent = JSON.parse(reqBody.toString('utf8')); } catch { /* not JSON */ }
        if (ct.includes('text/event-stream') || respText.trimStart().startsWith('data:')) {
          got = collapseOpenAISseResponse(respText);
        } else {
          try { got = asCallRecordReply(JSON.parse(respText)); } catch { got = { error: respText.slice(0, 500) }; }
        }
        const call = buildCallRecord({
          n: calls.length + 1,
          status: upstream.status,
        ms: Date.now() - startedAt,
        requestBytes: reqBody.length,
        responseBytes: respBody.length,
        sent,
        got
      });
        calls.push(call);
        onCall(call);
      }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ server, calls, url: `http://${host}:${server.address().port}` }));
  });
}
