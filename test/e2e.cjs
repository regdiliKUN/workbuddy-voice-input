/**
 * test/e2e.cjs — 真实浏览器端到端验证
 *
 * 用本机 Chrome + --use-fake-device-for-media-stream（假麦克风，输出 440Hz 正弦波），
 * 覆盖三条链路：
 *   1) 桩化 SpeechRecognition → 验证"边录边显示"与落字（DOM 层面）
 *   2) getUserMedia 拒绝 → 验证权限错误的 UI 呈现
 *   3) 真实录音 + 真实上传 /api/asr → 验证降级链路端到端能出字
 *
 * 前置：先启动 node src/asr-server.mjs（默认 8787，需 ASR_PROVIDER=mock 才有文本返回）
 * 运行：node test/e2e.cjs
 */
'use strict';

var PW = require('C:/Users/xukunhang/.workbuddy-ai/binaries/node/workspace/node_modules/playwright-core');
var CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
var BASE = process.env.BASE_URL || 'http://127.0.0.1:8787/';

var pass = 0, fail = 0, failures = [];
function ok(cond, msg) {
  if (cond) { pass++; console.log('  \u2713 ' + msg); }
  else { fail++; failures.push(msg); console.log('  \u2717 ' + msg); }
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

var FAKE_SR = function () {
  function R(text, isFinal) {
    var r = [{ transcript: text, confidence: 0.95 }];
    r.isFinal = !!isFinal;
    return r;
  }
  function FakeSR() {
    window.__sr = this;
    this.started = 0;
    this.continuous = false;
    this.interimResults = false;
  }
  FakeSR.prototype.start = function () { this.started++; };
  FakeSR.prototype.stop = function () {
    var self = this;
    setTimeout(function () { if (self.onend) self.onend(); }, 0);
  };
  FakeSR.prototype.abort = function () {};
  window.SpeechRecognition = FakeSR;
  window.webkitSpeechRecognition = FakeSR;
  window.__emitPartial = function (t) {
    window.__sr.onresult({ resultIndex: 0, results: [R(t, false)] });
  };
  window.__emitFinal = function (t) {
    window.__sr.onresult({ resultIndex: 0, results: [R(t, true)] });
  };
  window.__emitEnd = function () { window.__sr.onend(); };
  window.__emitError = function (code) { window.__sr.onerror({ error: code, message: code }); };
};

(async function run() {
  console.log('voice-input 端到端测试\n');

  var browser = await PW.chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required'
    ]
  });

  async function newPage(initScripts) {
    var ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1280, height: 900 } });
    var page = await ctx.newPage();
    var errors = [];
    page.on('pageerror', function (e) { errors.push('pageerror: ' + e.message); });
    page.on('console', function (m) { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    if (initScripts) for (var i = 0; i < initScripts.length; i++) await page.addInitScript(initScripts[i]);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    return { ctx: ctx, page: page, errors: errors };
  }

  /* ---------------- E1 页面加载 ---------------- */
  console.log('E1 页面加载与环境自检');
  {
    var a = await newPage(null);
    await a.page.waitForFunction(function () {
      return document.querySelector('#log').children.length > 0;
    }, null, { timeout: 8000 });
    var chips = await a.page.evaluate(function () {
      return {
        ctx: document.querySelector('#chipCtx').textContent,
        eng: document.querySelector('#chipEng').textContent,
        log: document.querySelector('#log').textContent,
        phase: document.querySelector('#micBtn').dataset.phase
      };
    });
    ok(chips.ctx.indexOf('安全上下文') === 0, '安全上下文判定正确：' + chips.ctx);
    ok(chips.eng === '实时转译可用', '能力探测为实时转译：' + chips.eng);
    ok(chips.phase === 'idle', '初始状态 idle');
    ok(chips.log.indexOf('webSpeech=true') > -1, '事件日志记录了环境自检');
    ok(a.errors.length === 0, '无 JS 报错' + (a.errors.length ? ' → ' + a.errors.join(' | ') : ''));
    await a.ctx.close();
  }

  /* ---------------- E2 边录边显示 + 落字 ---------------- */
  console.log('\nE2 桩化识别引擎：interim 实时显示 → final 落字 → 停止收尾');
  {
    var b = await newPage([FAKE_SR]);
    var p = b.page;
    await p.click('#micBtn');
    await p.waitForFunction(function () {
      return document.querySelector('#micBtn').dataset.phase === 'recording';
    }, null, { timeout: 5000 });
    ok(true, '点击后进入 recording');

    await p.evaluate(function () { window.__emitPartial('今天天气'); });
    var live = await p.textContent('#interim');
    ok(live === '今天天气', 'interim 实时显示在输入框下方：' + live);

    await p.evaluate(function () { window.__emitFinal('今天天气不错，我们出去走走吧'); });
    var afterFinal = await p.evaluate(function () {
      return {
        value: document.querySelector('#target').value,
        interim: document.querySelector('#interim').textContent,
        segs: document.querySelectorAll('#segs li').length
      };
    });
    ok(afterFinal.value.indexOf('今天天气不错') > -1, 'final 落入输入框');
    ok(afterFinal.interim === '', 'final 后 interim 清空');
    ok(afterFinal.segs === 1, 'segments 列表出现 1 条');

    await p.evaluate(function () { window.__emitEnd(); });
    await sleep(350);
    var restarts = await p.evaluate(function () { return document.querySelector('#log').textContent; });
    ok(restarts.indexOf('auto restart') > -1, '静音 end 触发自动重启（用户无感）');
    ok(await p.evaluate(function () { return document.querySelector('#micBtn').dataset.phase; }) === 'recording',
      '重启后仍是 recording');

    await p.evaluate(function () { window.__emitPartial('这句没说完'); });
    await p.click('#micBtn');
    await p.waitForFunction(function () {
      return document.querySelector('#micBtn').dataset.phase === 'idle';
    }, null, { timeout: 5000 });
    var tail = await p.evaluate(function () { return document.querySelector('#target').value; });
    ok(tail.indexOf('这句没说完') > -1, '停止时残留 interim 被落下（不漏字）');
    ok(b.errors.length === 0, '无 JS 报错' + (b.errors.length ? ' → ' + b.errors.join(' | ') : ''));
    await b.ctx.close();
  }

  /* ---------------- E3 权限被拒 ---------------- */
  console.log('\nE3 麦克风权限被拒绝：错误提示与修复引导');
  {
    var deny = function () {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: function () {
          var e = new Error('denied by test');
          e.name = 'NotAllowedError';
          return Promise.reject(e);
        }
      });
    };
    var c = await newPage([deny]);
    await c.page.click('#micBtn');
    await c.page.waitForSelector('#banner.show.err', { timeout: 5000 });
    var ban = await c.page.evaluate(function () {
      return {
        title: document.querySelector('#bannerTitle').textContent,
        text: document.querySelector('#bannerText').textContent,
        retry: document.querySelectorAll('#bannerActions button').length
      };
    });
    ok(ban.title.indexOf('权限') > -1, '错误标题指出权限问题：' + ban.title);
    ok(ban.text.indexOf('网站设置') > -1, '提示包含具体修复路径');
    ok(ban.retry === 0, '不可重试的错误不显示"重试"按钮（避免用户白点）');
    await c.ctx.close();
  }

  /* ---------------- E4 真实假麦克风 + 真实降级 ---------------- */
  console.log('\nE4 真实录音（假设备）→ 真实上传 /api/asr → 落字');
  {
    var noSpeech = function () {
      Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: undefined });
      Object.defineProperty(window, 'webkitSpeechRecognition', { configurable: true, value: undefined });
    };
    var d = await newPage([noSpeech]);
    var dp = d.page;

    var mic = await dp.evaluate(function () {
      return navigator.mediaDevices.getUserMedia({ audio: true }).then(function (s) {
        var n = s.getAudioTracks().length;
        s.getTracks().forEach(function (t) { t.stop(); });
        return n;
      }, function (e) { return 'err:' + e.name; });
    });
    ok(mic === 1, '假麦克风可用（getUserMedia 拿到 1 条音轨）');

    await dp.click('#micBtn');
    await dp.waitForFunction(function () {
      return document.querySelector('#micBtn').dataset.phase === 'recording';
    }, null, { timeout: 6000 });
    var eng = await dp.evaluate(function () {
      return document.querySelector('#log').textContent;
    });
    ok(eng.indexOf('engine=recorder') > -1, '无 Web Speech 时自动选中 recorder 引擎');

    await sleep(1200);
    await dp.click('#micBtn');
    await dp.waitForFunction(function () {
      return document.querySelector('#target').value.length > 0;
    }, null, { timeout: 15000 });

    var out = await dp.evaluate(function () {
      return {
        value: document.querySelector('#target').value,
        phase: document.querySelector('#micBtn').dataset.phase
      };
    });
    ok(out.value.indexOf('[mock]') > -1, '降级链路端到端出字：' + out.value.slice(0, 42) + '…');
    ok(out.phase === 'idle', '收尾后回到 idle');
    ok(d.errors.length === 0, '无 JS 报错' + (d.errors.length ? ' → ' + d.errors.join(' | ') : ''));
    await d.ctx.close();
  }

  /* ---------------- E5 移动端 ---------------- */
  console.log('\nE5 移动端：窄视口 + 触摸点击 + 触控目标尺寸');
  {
    var mctx = await browser.newContext({
      permissions: ['microphone'],
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 3,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    });
    var mp = await mctx.newPage();
    var merr = [];
    mp.on('pageerror', function (e) { merr.push(e.message); });
    await mp.addInitScript(FAKE_SR);
    await mp.goto(BASE, { waitUntil: 'domcontentloaded' });

    var layout = await mp.evaluate(function () {
      var b = document.querySelector('#micBtn').getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        w: Math.round(b.width),
        h: Math.round(b.height),
        right: Math.round(b.right)
      };
    });
    ok(layout.overflow <= 0, '窄屏无横向溢出（scrollWidth 不超出视口）');
    ok(layout.w >= 44 && layout.h >= 44, '触控目标 ' + layout.w + '×' + layout.h + ' ≥ 44px');
    ok(layout.right <= 390, '按钮完整落在视口内');

    await mp.tap('#micBtn');
    await mp.waitForFunction(function () {
      return document.querySelector('#micBtn').dataset.phase === 'recording';
    }, null, { timeout: 5000 });
    ok(true, '触摸点击可正常开始录音');

    await mp.evaluate(function () { window.__emitFinal('移动端说的一句话'); });
    var mv = await mp.evaluate(function () { return document.querySelector('#target').value; });
    ok(mv.indexOf('移动端说的一句话') > -1, '移动端落字正常');

    await mp.tap('#micBtn');
    await mp.waitForFunction(function () {
      return document.querySelector('#micBtn').dataset.phase === 'idle';
    }, null, { timeout: 5000 });
    ok(true, '再次触摸结束并回到 idle');
    ok(merr.length === 0, '无 JS 报错' + (merr.length ? ' → ' + merr.join(' | ') : ''));
    await mctx.close();
  }

  /* ---------------- E6 D1 回归：真实浏览器里的降级 ---------------- */
  console.log('\nE6 D1 回归：真实浏览器中 network 报错降级后，会话不被打断');
  {
    var netErrSR = function () {
      function FakeSR() { window.__sr = this; this.continuous = false; this.interimResults = false; }
      FakeSR.prototype.start = function () {
        var self = this;
        setTimeout(function () {
          if (self.onerror) self.onerror({ error: 'network', message: 'simulated network failure' });
        }, 120);
      };
      FakeSR.prototype.stop = function () {
        var s = this;
        setTimeout(function () { if (s.onend) s.onend(); }, 0);
      };
      FakeSR.prototype.abort = function () {
        var s = this;
        setTimeout(function () { if (s.onend) s.onend(); }, 0);
      };
      window.SpeechRecognition = FakeSR;
      window.webkitSpeechRecognition = FakeSR;
    };
    var e6 = await newPage([netErrSR]);
    var ep = e6.page;

    await ep.click('#micBtn');
    await ep.waitForFunction(function () {
      return document.querySelector('#log').textContent.indexOf('degrade') > -1;
    }, null, { timeout: 8000 });
    await sleep(500); // 给旧引擎的 onend 足够时间到达

    var st6 = await ep.evaluate(function () {
      return {
        phase: document.querySelector('#micBtn').dataset.phase,
        banner: document.querySelector('#bannerTitle').textContent + ' / ' +
                document.querySelector('#bannerText').textContent
      };
    });
    ok(st6.phase === 'recording', '降级后仍在 recording（旧 onend 未误杀会话）');
    ok(st6.banner.indexOf('录音缓存模式') > -1, '提示说明了已切换为录音模式：' + st6.banner.slice(0, 40));

    await sleep(1000);
    await ep.click('#micBtn');
    await ep.waitForFunction(function () {
      return document.querySelector('#target').value.indexOf('[mock]') > -1;
    }, null, { timeout: 15000 });
    ok(true, '降级后录音仍能完成转译并落字');
    ok(e6.errors.length === 0, '无 JS 报错' + (e6.errors.length ? ' → ' + e6.errors.join(' | ') : ''));
    await e6.ctx.close();
  }

  await browser.close();

  console.log('\n' + '-'.repeat(52));
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  if (fail) { console.log('失败项:'); failures.forEach(function (f) { console.log('  - ' + f); }); }
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.error('测试运行失败:', e && e.message);
  process.exit(2);
});
