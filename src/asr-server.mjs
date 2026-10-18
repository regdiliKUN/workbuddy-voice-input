/**
 * src/asr-server.mjs — 降级链路的服务端转译接口（零依赖）
 *
 * 作用：MediaRecorder 录完整段音频后 POST 到 /api/asr，由这里转成文字。
 * 这是 Firefox / 部分 Safari / 内置 WebView 上唯一能出字的通道。
 *
 * 启动：
 *   node src/asr-server.mjs                 # 默认 8787，未配置 provider 时返回 501
 *   ASR_PROVIDER=mock node src/asr-server.mjs   # 演示模式，回显固定文本，便于联调
 *   OPENAI_API_KEY=sk-xxx node src/asr-server.mjs  # 走 OpenAI Whisper
 *   ASR_URL=https://your-asr/transcribe node src/asr-server.mjs  # 转发到自有服务
 *
 * 接口约定：
 *   POST /api/asr   multipart/form-data: audio=<file>, lang=<string>
 *   200 { text: "...", provider: "openai", ms: 1234 }
 *   4xx/5xx { error: "code", message: "..." }
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8787);
const MAX_BYTES = 25 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webm': 'audio/webm',
  '.mp4': 'audio/mp4',
  '.svg': 'image/svg+xml'
};

function provider() {
  if (process.env.ASR_PROVIDER === 'mock') return 'mock';
  if (process.env.OPENAI_API_KEY) return 'openai';
  if (process.env.ASR_URL) return 'custom';
  return 'none';
}

/* ------------------------------------------------------------ multipart */

function parseMultipart(buf, boundary) {
  const sep = Buffer.from('--' + boundary);
  const parts = [];
  let idx = buf.indexOf(sep);
  while (idx !== -1) {
    const after = idx + sep.length;
    if (buf.slice(after, after + 2).toString() === '--') break;
    const headerStart = after + 2;
    const headerEnd = buf.indexOf('\r\n\r\n', headerStart);
    if (headerEnd === -1) break;
    const headers = buf.slice(headerStart, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const next = buf.indexOf(sep, bodyStart);
    const bodyEnd = next === -1 ? buf.length : next - 2;
    parts.push({ headers, data: buf.slice(bodyStart, bodyEnd) });
    idx = next;
  }
  return parts;
}

function fieldOf(headers, key) {
  const m = new RegExp(key + '="([^"]*)"', 'i').exec(headers);
  return m ? m[1] : '';
}

/* ------------------------------------------------------------ providers */

async function runMock({ lang }) {
  return `[mock] 收到一段音频（lang=${lang}），这是演示模式返回的固定文本。配置 OPENAI_API_KEY 或 ASR_URL 即可得到真实转译。`;
}

async function runOpenAI(file, { lang }) {
  const fd = new FormData();
  fd.append('file', file, file.name || 'speech.webm');
  fd.append('model', process.env.OPENAI_ASR_MODEL || 'whisper-1');
  fd.append('language', (lang || 'zh-CN').split('-')[0]);
  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: fd
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `openai http ${res.status}`);
  return data.text || '';
}

async function runCustom(file, { lang }) {
  const fd = new FormData();
  fd.append('audio', file, file.name || 'speech.webm');
  fd.append('lang', lang || 'zh-CN');
  const res = await fetch(process.env.ASR_URL, { method: 'POST', body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `upstream http ${res.status}`);
  return data.text || data.result || '';
}

/* ------------------------------------------------------------ handler */

function send(res, code, body, headers = {}) {
  const isJson = typeof body === 'object';
  res.writeHead(code, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    ...headers
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function handleAsr(req, res) {
  const started = Date.now();
  const p = provider();
  if (p === 'none') {
    return send(res, 501, {
      error: 'no-provider',
      message: '未配置转译服务：设置 OPENAI_API_KEY / ASR_URL，或用 ASR_PROVIDER=mock 演示。'
    });
  }

  const ct = req.headers['content-type'] || '';
  if (!ct.includes('multipart/form-data')) {
    return send(res, 415, { error: 'bad-content-type', message: '需要 multipart/form-data' });
  }
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  const boundary = m && (m[1] || m[2]);
  if (!boundary) return send(res, 400, { error: 'no-boundary', message: '缺少 boundary' });

  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BYTES) return send(res, 413, { error: 'too-large', message: '音频超过 25MB' });
    chunks.push(c);
  }

  const parts = parseMultipart(Buffer.concat(chunks), boundary);
  const audioPart = parts.find((x) => fieldOf(x.headers, 'name') === 'audio');
  const langPart = parts.find((x) => fieldOf(x.headers, 'name') === 'lang');
  if (!audioPart || !audioPart.data.length) {
    return send(res, 400, { error: 'no-audio', message: '缺少 audio 字段' });
  }

  const filename = fieldOf(audioPart.headers, 'filename') || 'speech.webm';
  const type = /Content-Type:\s*([^\r\n]+)/i.exec(audioPart.headers)?.[1]?.trim() || 'audio/webm';
  const file = new File([audioPart.data], filename, { type });
  const ctx = { lang: langPart ? langPart.data.toString('utf8') : 'zh-CN' };

  try {
    let text = '';
    if (p === 'mock') text = await runMock(ctx);
    else if (p === 'openai') text = await runOpenAI(file, ctx);
    else text = await runCustom(file, ctx);

    text = (text || '').trim();
    if (!text) return send(res, 422, { error: 'empty-result', message: '未识别到语音内容' });
    return send(res, 200, { text, provider: p, ms: Date.now() - started });
  } catch (e) {
    return send(res, 502, { error: 'upstream-failed', message: String(e && e.message || e) });
  }
}

/* ------------------------------------------------------------ static */

function serveStatic(req, res, pathname) {
  if (pathname === '/favicon.ico') return send(res, 204, '');
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/voice-input-demo.html';
  const target = path.join(ROOT, rel);
  if (!target.startsWith(ROOT)) return send(res, 403, 'forbidden');
  fs.readFile(target, (err, data) => {
    if (err) return send(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    return send(res, 204, '', {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': '*'
    });
  }
  if (url.pathname === '/api/health') {
    return send(res, 200, { ok: true, provider: provider() });
  }
  if (url.pathname === '/api/asr' && req.method === 'POST') {
    return handleAsr(req, res).catch((e) => send(res, 500, { error: 'internal', message: String(e) }));
  }
  if (req.method === 'GET') return serveStatic(req, res, url.pathname);
  return send(res, 405, 'method not allowed');
});

server.listen(PORT, '127.0.0.1', () => {
  const p = provider();
  console.log(`voice-input server  http://127.0.0.1:${PORT}/`);
  console.log(`ASR provider: ${p}${p === 'none' ? '（降级链路会返回 501，请配置 OPENAI_API_KEY 或 ASR_PROVIDER=mock）' : ''}`);
});
