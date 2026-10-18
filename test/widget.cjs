/**
 * test/widget.cjs — 小工具窗口的端到端验证（真实 Chrome，真实 --app= 启动方式）
 *
 * 用 --app= 打开独立窗口（和用户按热键时的启动方式完全一致），
 * 再通过 CDP 连上去断言：自动起识别 → interim 实时显示 → final 落字 → Enter 提交 → 窗口关闭。
 * ?dry=1 走"只写剪贴板、不模拟按键"分支，避免自动化往当前屏幕窗口打字。
 */
'use strict';

var fs = require('fs');
var os = require('os');
var path = require('path');
var { spawn } = require('child_process');
var PW = require('C:/Users/xukunhang/.workbuddy-ai/binaries/node/workspace/node_modules/playwright-core');

var CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
var BASE = process.env.DICTATE_URL || 'http://127.0.0.1:8790/';
var TMP = path.join(os.tmpdir(), 'wb-dictate.txt');
var CDP_PORT = 9333;

var pass = 0, fail = 0, failures = [];
function ok(c, m) {
  if (c) { pass++; console.log('  \u2713 ' + m); }
  else { fail++; failures.push(m); console.log('  \u2717 ' + m); }
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

var FAKE_SR = function () {
  function R(t, f) { var r = [{ transcript: t }]; r.isFinal = !!f; return r; }
  function FakeSR() { window.__sr = this; }
  FakeSR.prototype.start = function () { this.started = true; };
  FakeSR.prototype.stop = function () { var s = this; setTimeout(function () { s.onend && s.onend(); }, 0); };
  FakeSR.prototype.abort = function () { };
  window.SpeechRecognition = FakeSR;
  window.webkitSpeechRecognition = FakeSR;
  window.__partial = function (t) { window.__sr.onresult({ resultIndex: 0, results: [R(t, false)] }); };
  window.__final = function (t) { window.__sr.onresult({ resultIndex: 0, results: [R(t, true)] }); };
};

(async function run() {
  console.log('语音小工具 端到端测试（--app= 独立窗口）\n');

  var profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dictate-prof-'));
  var child = spawn(CHROME, [
    '--app=' + BASE + '?dry=1',
    '--remote-debugging-port=' + CDP_PORT,
    '--user-data-dir=' + profile,
    '--no-first-run',
    '--no-default-browser-check',
    '--use-fake-ui-for-media-stream',
    '--window-size=640,300'
  ], { detached: true, stdio: 'ignore' });

  var browser = null;
  for (var i = 0; i < 40; i++) {
    try { browser = await PW.chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT); break; }
    catch (e) { await sleep(250); }
  }
  if (!browser) { console.error('无法连接 Chrome CDP'); process.exit(2); }

  var ctx = browser.contexts()[0];
  var page = ctx.pages().find(function (p) { return p.url().indexOf('127.0.0.1') > -1; });
  if (!page) { console.error('未找到 app 窗口'); process.exit(2); }

  var errors = [];
  page.on('pageerror', function (e) { errors.push(e.message); });
  page.on('console', function (m) { if (m.type() === 'error') errors.push('console:' + m.text()); });

  // 注入桩后再刷新，让桩在页面脚本之前生效
  await page.addInitScript(FAKE_SR);
  await page.reload({ waitUntil: 'domcontentloaded' });

  await page.waitForFunction(function () {
    return document.querySelector('#status').textContent.indexOf('正在听') > -1;
  }, null, { timeout: 8000 });
  ok(true, '独立窗口打开即自动进入录音（无需额外操作）');
  ok(await page.evaluate(function () { return !!(window.__sr && window.__sr.started); }), '识别引擎已启动');

  await page.evaluate(function () { window.__partial('今天下午'); });
  ok((await page.textContent('#text')).indexOf('今天下午') > -1, 'interim 实时显示');
  ok(await page.evaluate(function () { return !!document.querySelector('#text .itm'); }), 'interim 带独立样式与光标');

  await page.evaluate(function () { window.__final('今天下午三点开会'); });
  ok((await page.textContent('#text')).indexOf('今天下午三点开会') > -1, 'final 内容进入文本区');
  ok(await page.evaluate(function () { return document.querySelectorAll('#text .fin').length; }) === 1, 'segments 渲染为已确认片段');

  try { fs.unlinkSync(TMP); } catch (e) {}
  await page.keyboard.press('Enter');
  await sleep(1500);

  var pasted = fs.existsSync(TMP) ? fs.readFileSync(TMP, 'utf8') : '';
  ok(pasted.indexOf('今天下午三点开会') > -1, 'Enter 后文本送达服务端并写入剪贴板');
  ok(page.isClosed(), '提交后独立窗口自动关闭（焦点回到原应用）');
  ok(errors.length === 0, '无 JS 报错' + (errors.length ? ' → ' + errors.join(' | ') : ''));

  try { await browser.close(); } catch (e) {}
  try { process.kill(-child.pid); } catch (e) { try { child.kill(); } catch (_) {} }

  console.log('\n' + '-'.repeat(48));
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  if (fail) { console.log('失败项:'); failures.forEach(function (f) { console.log('  - ' + f); }); }
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.error('测试运行失败:', e && e.message);
  process.exit(2);
});
