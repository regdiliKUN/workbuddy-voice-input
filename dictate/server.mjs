/**
 * dictate/server.mjs — 语音输入小工具的本体
 *
 * 职责：
 *   1) 托管小窗页面（和接口同源，免 CORS）
 *   2) 接收识别结果 → 写剪贴板 → 模拟 Ctrl+V 粘贴到当前焦点窗口
 *
 * 设计要点：
 *   - 只监听 127.0.0.1，不对外暴露
 *   - 粘贴前有 ~700ms 延迟：小窗要先关掉，焦点才会回到 WorkBuddy
 *   - 粘贴失败不丢内容：文本已经在剪贴板里，返回 ok:false 让前端提示手动粘贴
 *   - ?dry=1 只写剪贴板、不按键，供自动化测试用
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DICTATE_PORT || 8790);
const IS_WIN = process.platform === 'win32';

function json(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(body));
}

function run(cmd, args) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    try {
      const cp = execFile(cmd, args, { windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
        finish({ ok: !err, err: err ? String(err.message) : '', stderr: String(stderr || '') });
      });
      cp.on('error', (e) => finish({ ok: false, err: String(e && e.message) }));
    } catch (e) {
      // 进程被策略拦截等极端情况：不能让整个服务挂掉
      finish({ ok: false, err: String(e && e.message) });
    }
  });
}

/* ------------------------------------------------------------ 剪贴板 / 粘贴 */

const TMP = path.join(os.tmpdir(), 'wb-dictate.txt');

async function setClipboard(text) {
  fs.writeFileSync(TMP, text, 'utf8');
  if (!IS_WIN) return false;
  // 用文件传递内容，避免命令行长文本/引号转义问题
  const r = await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Get-Content -Raw -Encoding UTF8 '${TMP}' | Set-Clipboard`
  ]);
  return r.ok;
}

async function sendPaste() {
  if (!IS_WIN) return false;
  const r = await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("^v")'
  ]);
  return r.ok;
}

/* ------------------------------------------------------------ HTTP */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function serveFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 1024 * 100) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  try {
    if (p === '/' || p === '/index.html') return serveFile(res, path.join(HERE, 'index.html'));
    if (p === '/voice-input.js') return serveFile(res, path.join(HERE, '..', 'src', 'voice-input.js'));
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (p === '/health') return json(res, 200, { ok: true, port: PORT, platform: process.platform });

    if (p === '/commit' && req.method === 'POST') {
      let text = '';
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        text = String(body.text || '').trim();
      } catch (e) {
        return json(res, 400, { ok: false, error: 'bad-json' });
      }
      if (!text) return json(res, 400, { ok: false, error: 'empty' });

      const clipped = await setClipboard(text);
      if (!clipped) {
        // 内容仍然回给前端，让用户至少能手动复制
        return json(res, 500, { ok: false, error: 'clipboard-failed', text });
      }

      // dry：只写剪贴板，供自动化测试
      if (url.searchParams.get('dry') === '1') {
        return json(res, 200, { ok: true, pasted: false, text });
      }

      // 等小窗关闭、焦点回到原窗口，再按键
      await new Promise((r) => setTimeout(r, 700));
      const pasted = await sendPaste();
      return json(res, 200, {
        ok: true,
        pasted,
        text,
        hint: pasted ? '' : '已复制到剪贴板，请按 Ctrl+V 粘贴'
      });
    }

    json(res, 404, { ok: false, error: 'not-found' });
  } catch (e) {
    // 任何单次请求的异常都不应带走整个服务
    try { json(res, 500, { ok: false, error: 'internal', message: String(e && e.message) }); } catch (_) {}
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`dictate ready  http://127.0.0.1:${PORT}/`);
});
