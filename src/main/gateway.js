'use strict';
// Local OpenAI-compatible API on 127.0.0.1. Windows apps that let you set an "OpenAI base URL"
// (chat clients, coding assistants, note apps, scripts...) send requests here; each request
// becomes a job on your Colab runtime and the answer is returned in OpenAI's format.
//
// Only reachable from this PC, and every request needs the key of an app you added.

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveModel, chatCode, ggufChatCode, imageCode, sttCode, normalizeMessages, parseSize } = require('./apiJobs');
const { writeAll, partSize } = require('./continueReply');

const ANON_APP = { id: 'lmstudio-compat', name: 'LM Studio-compatible client' };

const MAX_BODY = 50 * 1024 * 1024;
const KEEPALIVE_MS = 10_000;

class HttpError extends Error {
  constructor(status, message, type = 'invalid_request_error') {
    super(message);
    this.status = status;
    this.type = type;
  }
}

function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) throw new HttpError(400, 'Missing multipart boundary.');
  const boundary = Buffer.from(`--${(m[1] || m[2]).trim()}`);
  const parts = [];
  let pos = buf.indexOf(boundary);
  while (pos !== -1) {
    pos += boundary.length;
    if (buf.slice(pos, pos + 2).toString() === '--') break;
    pos += 2; // CRLF after boundary
    const headEnd = buf.indexOf('\r\n\r\n', pos);
    if (headEnd < 0) break;
    const headers = buf.slice(pos, headEnd).toString('utf8');
    const next = buf.indexOf(boundary, headEnd + 4);
    if (next < 0) break;
    const name = /(?:^|;)\s*name="([^"]*)"/im.exec(headers);
    const filename = /filename="([^"]*)"/i.exec(headers);
    const ct = /content-type:\s*([^\r\n]+)/i.exec(headers);
    parts.push({ name: name && name[1], filename: filename && filename[1], contentType: ct && ct[1].trim(), data: buf.slice(headEnd + 4, next - 2) });
    pos = next;
  }
  return parts;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Request body too large (max 50 MB).'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const rid = (p) => `${p}-${crypto.randomBytes(12).toString('hex')}`;

class Gateway {
  /**
   * @param {object} o
   * @param {() => {port:number, models:Array}} o.config
   * @param {import('./apps').AppRegistry} o.apps
   * @param {(spec:object) => Promise<object>} o.runJob      resolves with the finished job record
   * @param {(rec:object, name:string) => Buffer|null} o.readOutput
   * @param {(jobId:string, name:string) => string|null} o.outputPath
   * @param {(evt:object) => void} [o.onRequest]
   * @param {{enabled:()=>boolean, colabAvailable:()=>boolean, complete:(a:object)=>Promise<object>}} [o.local]
   *        LM Studio fallback: answers chat requests on this PC when Colab can't
   * @param {boolean} [o.allowAnonymous]  accept requests without a valid key (LM Studio-compatible port)
   */
  constructor({ config, apps, runJob, readOutput, outputPath, onRequest = () => {}, local = null, live = null, allowAnonymous = false, internalKey = null, contextOf = require('./contextSize').contextOf, onContext = () => {} }) {
    Object.assign(this, { config, apps, runJob, readOutput, outputPath, onRequest, local, live, allowAnonymous, internalKey, contextOf: (m) => contextOf(m), onContext });
    this.server = null;
    this.port = null;
    this.lastError = null;
    this.inFlight = 0;
  }

  get running() {
    return !!this.server && this.server.listening;
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port || this.config().port}/v1`;
  }

  status() {
    return { running: this.running, port: this.port || this.config().port, baseUrl: this.baseUrl, error: this.lastError, inFlight: this.inFlight };
  }

  start() {
    if (this.running) return Promise.resolve(this.status());
    const port = this.config().port;
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => this.handle(req, res));
      server.requestTimeout = 0; // Colab jobs can take minutes
      server.headersTimeout = 60_000;
      server.on('error', (e) => {
        this.lastError = e.code === 'EADDRINUSE' ? `Port ${port} is already used by another program. Pick another port.` : e.message;
        this.lastErrorCode = e.code || null;
        this.server = null;
        resolve(this.status());
      });
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        this.lastError = null;
        this.lastErrorCode = null;
        resolve(this.status());
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const s = this.server;
      this.server = null;
      s.close(() => resolve());
      if (s.closeAllConnections) s.closeAllConnections();
    });
  }

  authenticate(req) {
    const h = req.headers;
    // a key in the address (http://127.0.0.1:8765/k/<key>/v1): for programs that keep API keys in places
    // Colab Connect can't fill in (Craft Anything stores them in the Windows credential store)
    let key = req.pathKey || h['x-api-key'] || h['api-key'];
    const auth = h.authorization || '';
    if (!key && /^Bearer\s+/i.test(auth)) key = auth.replace(/^Bearer\s+/i, '').trim();
    if (this.internalKey && key && String(key).length === this.internalKey.length && crypto.timingSafeEqual(Buffer.from(String(key)), Buffer.from(this.internalKey))) {
      return { id: 'builtin-chat', name: 'Colab Connect chat' }; // the app's own Chat page
    }
    const app = key && this.apps.byKey(String(key));
    if (!app && this.allowAnonymous) return ANON_APP;
    if (!app) throw new HttpError(401, 'Invalid or missing API key. Add this program under "Windows apps" in Colab Connect and use its key.', 'authentication_error');
    if (app.disabled) throw new HttpError(403, `"${app.name}" is disabled in Cloud AI Studio.`, 'permission_error');
    return app;
  }

  async handle(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Api-Key, Api-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.headers['x-colab-connect-hop']) {
      // A request we forwarded to "LM Studio" came back to us: the LM Studio address points at Colab Connect.
      return sendJson(res, 508, { error: { message: 'Loop detected: the LM Studio server address points back to Colab Connect. Use a different port for one of them.', type: 'loop_detected' }, service: 'colab-connect' });
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const keyed = /^\/k\/([A-Za-z0-9_-]{16,128})(\/.*)?$/.exec(url.pathname);
    if (keyed) req.pathKey = keyed[1];
    const p = (keyed ? keyed[2] || '/' : url.pathname).replace(/\/+$/, '') || '/';
    let app = null;
    try {
      if (p === '/' || p === '/health') return sendJson(res, 200, { ok: true, service: 'colab-connect', baseUrl: this.baseUrl });

      const file = /^\/files\/([\w-]+)\/([^/]+)$/.exec(p);
      if (file && req.method === 'GET') {
        const fp = this.outputPath(file[1], decodeURIComponent(file[2]));
        if (!fp) throw new HttpError(404, 'File not found.');
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return fs.createReadStream(fp).pipe(res);
      }

      app = this.authenticate(req);
      const v = p.replace(/^\/v1(?=\/)/, '');
      if (req.method === 'GET' && v === '/models') return sendJson(res, 200, this.listModels());
      if (req.method === 'GET' && v.startsWith('/models/')) {
        const m = this.listModels().data.find((x) => x.id === decodeURIComponent(v.slice(8)));
        if (!m) throw new HttpError(404, 'Model not found.');
        return sendJson(res, 200, m);
      }
      if (req.method !== 'POST') throw new HttpError(404, `Unknown endpoint ${req.method} ${p}`);

      const body = await readBody(req);
      this.inFlight++;
      this.apps.touch(app.id);
      this.onRequest({ app: app.name, endpoint: v, at: Date.now() });
      try {
        if (v === '/chat/completions') return await this.chat(res, app, this.json(body), 'chat');
        if (v === '/completions') return await this.chat(res, app, this.json(body), 'text');
        if (v === '/images/generations') return await this.images(res, app, this.json(body));
        if (v === '/embeddings') return await this.embeddings(res, app, this.json(body));
        if (v === '/audio/transcriptions') return await this.transcribe(res, app, body, req.headers['content-type']);
        throw new HttpError(404, `Unknown endpoint POST ${p}`);
      } finally {
        this.inFlight--;
      }
    } catch (e) {
      const status = e.status || 500;
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ error: { message: e.message, type: e.type || 'colab_error' } })}\n\n`);
          res.end('data: [DONE]\n\n');
        }
        return;
      }
      sendJson(res, status, { error: { message: e.message, type: e.type || (status >= 500 ? 'colab_error' : 'invalid_request_error'), code: null, ...(e.partial ? { partial: e.partial } : {}) } });
    }
  }

  json(buf) {
    try {
      return JSON.parse(buf.toString('utf8') || '{}');
    } catch (_) {
      throw new HttpError(400, 'Request body is not valid JSON.');
    }
  }

  listModels() {
    const created = Math.floor(Date.now() / 1000);
    const models = this.config().models || [];
    const list = models.some((m) => m.type === 'embed') ? models : [...models, require('./apiJobs').EMBED_MODEL];
    return { object: 'list', data: list.map((m) => ({ id: m.id, object: 'model', created, owned_by: 'colab-connect', type: m.type === 'embed' ? 'embeddings' : m.type, hf_model: m.hf, ...(m.n_ctx ? { max_context_length: m.n_ctx } : {}) })) };
  }

  async exec(spec, app) {
    const rec = await this.runJob({ ...spec, source: { type: 'api', app: app.name, appId: app.id } });
    if (rec.status === 'cancelled') throw new HttpError(499, 'The request was stopped.', 'cancelled'); // < 500: no fallback
    if (rec.status !== 'done') throw new HttpError(502, rec.error || `The Colab job ended with status "${rec.status}".`, 'colab_error');
    const raw = this.readOutput(rec, 'response.json');
    if (!raw) throw new HttpError(502, 'The Colab job finished without a response.', 'colab_error');
    return { rec, out: JSON.parse(raw.toString('utf8')) };
  }

  async chat(res, app, body, mode) {
    const model = resolveModel(this.config().models, body.model, 'chat');
    const messages = mode === 'text' ? [{ role: 'user', content: Array.isArray(body.prompt) ? body.prompt.join('\n') : String(body.prompt ?? '') }] : normalizeMessages(body.messages);
    const stop = body.stop == null ? [] : [].concat(body.stop).map(String).slice(0, 4);
    const payload = {
      hf_model: model.hf,
      messages,
      temperature: body.temperature == null ? 0.7 : Math.max(0, Math.min(2, Number(body.temperature))),
      top_p: body.top_p == null ? 1 : Math.max(0.01, Math.min(1, Number(body.top_p))),
      stop,
      // the model's saved defaults (Models page → settings), then what this request asks for
      ...require('./apiJobs').samplingFromBody(model.defaults || {}),
      ...require('./apiJobs').samplingFromBody(body),
    };
    if (body.temperature == null && model.defaults && model.defaults.temperature != null) payload.temperature = Math.max(0, Math.min(2, Number(model.defaults.temperature)));
    if (body.top_p == null && model.defaults && model.defaults.top_p != null) payload.top_p = Math.max(0.01, Math.min(1, Number(model.defaults.top_p)));
    if (model.engine === 'gguf') {
      payload.gguf_file = model.file;
      if (model.n_ctx) payload.n_ctx = model.n_ctx;
      if (model.flash_attn === false) payload.flash_attn = false;
      if (Number.isInteger(model.gpu_layers) && model.gpu_layers >= 0) payload.n_gpu_layers = model.gpu_layers; // GPU offload (rest on the CPU)
      if (model.revision) payload.revision = model.revision; // pinned commit of the model repository
      if (model.sha256) payload.sha256 = model.sha256; // checked on the GPU after a download
    }
    // No limit asked for (or -1, as LM Studio writes it): the reply is as long as it needs to be.
    const asked = Number(body.max_completion_tokens ?? body.max_tokens);
    const limit = asked > 0 ? Math.floor(asked) : 0;
    const ctx = this.contextOf(model);
    payload.max_tokens = limit || partSize(messages, ctx);
    const spec = {
      title: `API ${mode === 'text' ? 'completion' : 'chat'} · ${app.name}`,
      ...(model.needGb ? { needGb: model.needGb } : {}), // big models go only to GPUs they fit
      modelKey: `${model.engine || 'hf'}:${model.hf}:${model.file || ''}`, // lets the app restart the GPU process when you switch models
      ...(typeof body.cc_request_id === 'string' ? { requestId: body.cc_request_id.slice(0, 64) } : {}), // live streaming + Stop in the app's Chat
      ...(model.engine === 'gguf' ? { ggufModel: { hf: model.hf, file: model.file, needGb: model.needGb || null } } : {}), // Kaggle model cache
      ...(body.cc_allow_failover === true ? { allowFailover: true } : {}), // you allowed the other provider for this message
      // the GPU you picked for this chat (Kaggle username or Google account); Auto when absent
      ...(typeof body.cc_account === 'string' && body.cc_account ? { account: body.cc_account.slice(0, 200) } : {}),
    };
    const id = rid(mode === 'text' ? 'cmpl' : 'chatcmpl');
    const created = Math.floor(Date.now() / 1000);

    // Colab first; LM Studio on this PC when no Colab runtime can take it, or when the Colab job fails.
    const lm = this.local && this.local.enabled();
    const produceOnce = async (payload) => {
      const runLocal = async () => {
        const out = await this.local.complete({ requestedModel: body.model, messages: payload.messages, payload });
        this.onRequest({ app: app.name, endpoint: 'lmstudio-fallback', at: Date.now() });
        return { out, via: 'lmstudio' };
      };
      // GGUF chat on a live engine (model kept loaded on a GPU, reply streamed directly): no job, no reload.
      if (this.live && model.engine === 'gguf') {
        try {
          const out = await this.live({ entry: model, payload, requestId: spec.requestId || null, allowFailover: !!spec.allowFailover, account: spec.account || null });
          if (out) {
            if (out.cancelled) throw new HttpError(499, 'The request was stopped.', 'cancelled');
            return { out, via: 'live' };
          }
        } catch (e) {
          if (e.status === 499) throw e;
          // at most once: a prompt the engine already accepted is not sent again to another GPU
          if (e.dispatched || e.partial) throw Object.assign(new HttpError(502, `The reply was interrupted after the model started on it (${String(e.message || 'connection lost').slice(0, 160)}). Your message is kept: send it again to retry.`, 'interrupted'), { partial: e.partial || '' });
          // live engine unavailable before it took the prompt: fall through to a normal GPU job
        }
      }
      if (lm && !this.local.colabAvailable()) return runLocal();
      try {
        return { ...(await this.exec({ ...spec, code: model.engine === 'gguf' ? ggufChatCode(payload) : chatCode(payload) }, app)), via: 'colab' };
      } catch (e) {
        if (lm && (e.status || 500) >= 500) return runLocal();
        throw e;
      }
    };

    // One part for the app's own chat (it continues by itself) and for JSON; everything else is written to its end.
    let gone = false;
    res.on('close', () => (gone = !res.writableEnded)); // the program that asked has left: don't keep writing
    const produce = async (onPart) => {
      if (body.cc_part === true) return produceOnce(body.cc_continue === true ? { ...payload, continue: true } : payload);
      if (payload.json_schema || payload.json_mode) return produceOnce(payload);
      let via = null;
      const r = await writeAll({
        messages,
        ctx,
        limit,
        stopped: () => gone,
        onPart,
        once: async (p) => {
          const one = { ...payload, messages: p.messages, max_tokens: p.maxTokens };
          if (p.continuing) one.continue = true;
          if (p.noThinking) delete one.thinking;
          const x = await produceOnce(one);
          via = x.via;
          return { out: x.out, content: x.out.text, reasoning: x.out.reasoning, finishReason: x.out.finish_reason, prefilled: x.out.prefilled, usage: { completion_tokens: x.out.completion_tokens } };
        },
      });
      return { out: { ...r.out, text: r.content, reasoning: r.reasoning, finish_reason: r.finishReason, completion_tokens: r.usage ? r.usage.completion_tokens : 0 }, via };
    };

    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': waiting for Colab\n\n');
      const ka = setInterval(() => res.write(': still working on Colab\n\n'), KEEPALIVE_MS);
      try {
        const chunk = (delta, finish) =>
          mode === 'text'
            ? { id, object: 'text_completion', created, model: model.id, choices: [{ index: 0, text: delta.content || '', finish_reason: finish }] }
            : { id, object: 'chat.completion.chunk', created, model: model.id, choices: [{ index: 0, delta, finish_reason: finish }] };
        if (mode !== 'text') res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content: '' }, null))}\n\n`);
        let sent = 0; // a long reply goes out part by part
        const { out } = await produce((text) => {
          res.write(`data: ${JSON.stringify(chunk({ content: text.slice(sent) }, null))}\n\n`);
          sent = text.length;
        });
        if (mode !== 'text' && out.reasoning) res.write(`data: ${JSON.stringify(chunk({ reasoning_content: out.reasoning }, null))}\n\n`);
        res.write(`data: ${JSON.stringify(chunk({ content: String(out.text || '').slice(sent) }, null))}\n\n`);
        res.write(`data: ${JSON.stringify(chunk({}, out.finish_reason || 'stop'))}\n\n`);
        res.end('data: [DONE]\n\n');
      } finally {
        clearInterval(ka);
      }
      return;
    }

    const { out, via } = await produce();
    if (out.n_ctx && via !== 'lmstudio') this.onContext(model, out.n_ctx);
    res.setHeader('X-Served-By', via);
    if (out.account) res.setHeader('X-Served-Account', String(out.account));
    const usage = { prompt_tokens: out.prompt_tokens || 0, completion_tokens: out.completion_tokens || 0, total_tokens: (out.prompt_tokens || 0) + (out.completion_tokens || 0) };
    if (mode === 'text') {
      return sendJson(res, 200, { id, object: 'text_completion', created, model: model.id, choices: [{ index: 0, text: out.text, finish_reason: out.finish_reason || 'stop', logprobs: null }], usage });
    }
    return sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model: model.id,
      choices: [{ index: 0, message: { role: 'assistant', content: out.text, ...(out.reasoning ? { reasoning_content: out.reasoning } : {}), ...(out.prefilled && body.cc_part ? { cc_prefilled: true } : {}) }, finish_reason: out.finish_reason || 'stop', logprobs: null }],
      usage,
      // speed, as LM Studio reports it
      stats: { tokens_per_second: out.tokens_per_second || null, time_to_first_token: out.time_to_first_token == null ? null : out.time_to_first_token, generation_time: out.secs || null, context_length: out.n_ctx || null },
    });
  }

  /** OpenAI / LM Studio /v1/embeddings: texts → vectors (sentence-transformers on a GPU account). */
  async embeddings(res, app, body) {
    const { embedCode, EMBED_MODEL } = require('./apiJobs');
    const input = [].concat(body.input ?? []).map((x) => (typeof x === 'string' ? x : JSON.stringify(x)));
    if (!input.length) throw new HttpError(400, '"input" is required (a string or a list of strings).');
    if (input.length > 512) throw new HttpError(400, 'Up to 512 texts per request.');
    const configured = (this.config().models || []).filter((m) => m.type === 'embed');
    const req = body.model ? String(body.model) : '';
    const model = configured.find((m) => m.id === req || m.hf === req) || (/^[\w.-]+\/[\w.-]+$/.test(req) && !/gguf/i.test(req) ? { id: req, hf: req } : null) || configured[0] || EMBED_MODEL;
    const { out } = await this.exec({ title: `API embeddings · ${app.name}`, code: embedCode({ hf_model: model.hf, input: input.map((t) => t.slice(0, 32_000)) }), modelKey: `embed:${model.hf}` }, app);
    return sendJson(res, 200, {
      object: 'list',
      model: model.id,
      data: (out.data || []).map((embedding, index) => ({ object: 'embedding', index, embedding })),
      usage: { prompt_tokens: out.prompt_tokens || 0, total_tokens: out.prompt_tokens || 0 },
    });
  }

  async images(res, app, body) {
    if (!body.prompt) throw new HttpError(400, '"prompt" is required.');
    const model = resolveModel(this.config().models, body.model, 'image');
    const { width, height } = parseSize(body.size);
    const payload = {
      hf_model: model.hf,
      prompt: String(body.prompt).slice(0, 4000),
      negative_prompt: body.negative_prompt ? String(body.negative_prompt).slice(0, 2000) : '',
      n: Math.max(1, Math.min(4, Number(body.n) || 1)),
      width,
      height,
      steps: Number(body.steps) || model.steps || 25,
      guidance: body.guidance_scale != null ? Number(body.guidance_scale) : model.guidance != null ? model.guidance : 7,
    };
    const { rec, out } = await this.exec({ title: `API image · ${app.name}`, code: imageCode(payload), modelKey: `image:${model.hf}` }, app);
    const data = [];
    for (let i = 0; i < (out.count || 0); i++) {
      const name = `image_${i}.png`;
      if (body.response_format === 'url') data.push({ url: `http://127.0.0.1:${this.port}/files/${rec.id}/${name}`, revised_prompt: payload.prompt });
      else {
        const buf = this.readOutput(rec, name);
        if (buf) data.push({ b64_json: buf.toString('base64'), revised_prompt: payload.prompt });
      }
    }
    return sendJson(res, 200, { created: Math.floor(Date.now() / 1000), data });
  }

  async transcribe(res, app, body, contentType) {
    const parts = parseMultipart(body, contentType);
    const field = (n) => {
      const x = parts.find((p) => p.name === n && !p.filename);
      return x ? x.data.toString('utf8') : undefined;
    };
    const file = parts.find((p) => p.name === 'file' && p.filename !== undefined);
    if (!file || !file.data.length) throw new HttpError(400, 'Upload the audio as the "file" form field.');
    const model = resolveModel(this.config().models, field('model'), 'stt');
    const dir = path.join(os.tmpdir(), 'colab-connect-uploads');
    fs.mkdirSync(dir, { recursive: true });
    const safe = path.basename(file.filename || 'audio').replace(/[^\w.-]/g, '_') || 'audio';
    const tmp = path.join(dir, `${crypto.randomBytes(6).toString('hex')}-${safe}`);
    fs.writeFileSync(tmp, file.data);
    try {
      const payload = { hf_model: model.hf, language: field('language') || null };
      const { out } = await this.exec({ title: `API transcription · ${app.name}`, code: sttCode(payload), inputs: [tmp], modelKey: `stt:${model.hf}` }, app);
      const fmt = field('response_format') || 'json';
      if (fmt === 'text') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(out.text);
      }
      if (fmt === 'verbose_json') {
        return sendJson(res, 200, { task: 'transcribe', language: payload.language, text: out.text, segments: (out.chunks || []).map((c, i) => ({ id: i, start: c.start, end: c.end, text: c.text })) });
      }
      return sendJson(res, 200, { text: out.text });
    } finally {
      fs.rm(tmp, { force: true }, () => {});
    }
  }
}

module.exports = { Gateway, parseMultipart, HttpError };
