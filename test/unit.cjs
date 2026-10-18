/**
 * test/unit.cjs — 语音输入核心的单元测试
 *
 * 不依赖浏览器：用桩对象模拟 SpeechRecognition / MediaRecorder / getUserMedia，
 * 从而可以精确注入"静音自动 end""network 报错""授权期间取消"这些真实环境难复现的事件。
 *
 * 运行：node test/unit.cjs
 */
'use strict';

var path = require('path');
var VoiceInput = require(path.join(__dirname, '..', 'src', 'voice-input.js'));

var pass = 0, fail = 0, failures = [];

function ok(cond, msg) {
  if (cond) { pass++; console.log('  \u2713 ' + msg); }
  else { fail++; failures.push(msg); console.log('  \u2717 ' + msg); }
}

function eq(a, b, msg) { ok(a === b, msg + ' (期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a) + ')'); }

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ---------------------------------------------------------------- 桩对象 */

function mkResult(text, isFinal) {
  var r = [{ transcript: text, confidence: 0.9 }];
  r.isFinal = !!isFinal;
  return r;
}

function FakeSR() {
  FakeSR.instances.push(this);
  this.started = 0;
  this.stopped = 0;
  this.continuous = false;
  this.interimResults = false;
  this.lang = '';
  this._throwOnStart = null;
}
FakeSR.instances = [];
FakeSR.last = function () { return FakeSR.instances[FakeSR.instances.length - 1]; };
FakeSR.prototype.start = function () {
  if (this._throwOnStart) { var e = new Error('already started'); e.name = 'InvalidStateError'; throw e; }
  this.started++;
};
FakeSR.prototype.stop = function () {
  this.stopped++;
  var self = this;
  setTimeout(function () { if (self.onend) self.onend(); }, 0);
};
FakeSR.prototype.abort = function () {
  this.stopped++;
  // 真实 Chrome 的 abort() 会异步触发 onend——D1 这个缺陷正是靠这个行为暴露的
  var self = this;
  setTimeout(function () { if (self.onend) self.onend(); }, 0);
};
FakeSR.prototype.emitPartial = function (t) {
  if (this.onresult) this.onresult({ resultIndex: 0, results: [mkResult(t, false)] });
};
FakeSR.prototype.emitFinal = function (t) {
  if (this.onresult) this.onresult({ resultIndex: 0, results: [mkResult(t, true)] });
};
FakeSR.prototype.emitError = function (code) {
  if (this.onerror) this.onerror({ error: code, message: 'fake ' + code });
};
FakeSR.prototype.emitEnd = function () { if (this.onend) this.onend(); };

function FakeMR(stream, opts) {
  this.stream = stream;
  this.mimeType = (opts && opts.mimeType) || 'audio/webm';
  this.state = 'inactive';
  FakeMR.instances.push(this);
}
FakeMR.instances = [];
FakeMR.isTypeSupported = function () { return true; };
FakeMR.prototype.start = function () {
  this.state = 'recording';
  var self = this;
  setTimeout(function () {
    if (self.ondataavailable) self.ondataavailable({ data: new Blob(['fakeaudio'], { type: 'audio/webm' }) });
  }, 5);
};
FakeMR.prototype.stop = function () {
  this.state = 'inactive';
  var self = this;
  setTimeout(function () { if (self.onstop) self.onstop(); }, 0);
};

function mkStream() {
  var track = {
    kind: 'audio',
    stopped: false,
    _ended: [],
    stop: function () { this.stopped = true; },
    addEventListener: function (n, fn) { if (n === 'ended') this._ended.push(fn); },
    fireEnded: function () { this._ended.forEach(function (f) { f(); }); }
  };
  return { getTracks: function () { return [track]; }, getAudioTracks: function () { return [track]; }, _track: track };
}

var REAL_FETCH = globalThis.fetch;

function setup(over) {
  over = over || {};
  FakeSR.instances = [];
  FakeMR.instances = [];

  var stream = mkStream();
  var gum = over.gum || function () { return Promise.resolve(stream); };

  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: over.ua || 'Mozilla/5.0 Chrome/130',
      mediaDevices: { getUserMedia: gum }
    },
    configurable: true, writable: true
  });
  globalThis.isSecureContext = over.secure !== false;
  globalThis.SpeechRecognition = over.noWebSpeech ? undefined : FakeSR;
  globalThis.MediaRecorder = over.noMediaRecorder ? undefined : FakeMR;
  globalThis.fetch = over.fetch || REAL_FETCH;
  globalThis.window = globalThis;
  return stream;
}

function mkVI(over) {
  var events = { partial: [], final: [], state: [], error: [], level: [] };
  var vi = VoiceInput.create(Object.assign({
    restartDelayMs: 5,
    finalGraceMs: 30,
    maxDurationMs: 60000,
    onPartial: function (t) { events.partial.push(t); },
    onFinal: function (t) { events.final.push(t); },
    onState: function (s) { events.state.push(s.phase); },
    onError: function (e) { events.error.push(e); },
    onLevel: function (v) { events.level.push(v); }
  }, over || {}));
  return { vi: vi, ev: events };
}

/* ---------------------------------------------------------------- 用例 */

var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('T1 能力探测：Chrome 桌面应判定可实时转译', async function () {
  setup();
  var sup = VoiceInput.getSupport();
  eq(sup.realtime, true, 'realtime');
  eq(sup.hasWebSpeech, true, 'hasWebSpeech');
  eq(sup.canFallback, true, 'canFallback');
  eq(sup.inAppWebView, false, 'inAppWebView');
});

test('T2 正常链路：requesting → recording → 边录边显示 → final 落字 → idle', async function () {
  setup();
  var t = mkVI();
  var started = await t.vi.start();
  eq(started, true, 'start 返回 true');
  eq(t.vi.getState().phase, 'recording', '进入 recording');
  ok(t.ev.state.indexOf('requesting') > -1, '经过 requesting 态');
  eq(t.vi.getState().engineKind, 'webspeech', '选中 webspeech 引擎');

  var sr = FakeSR.last();
  sr.emitPartial('今天');
  eq(t.vi.getState().interim, '今天', 'interim 实时可见');
  eq(t.ev.partial[t.ev.partial.length - 1], '今天', 'onPartial 已回调');

  sr.emitFinal('今天天气不错');
  eq(t.vi.getState().segments.length, 1, 'segments 增加一条');
  eq(t.ev.final[0], '今天天气不错', 'onFinal 收到文本');
  eq(t.vi.getState().interim, '', 'final 后 interim 清空');

  t.vi.stop();
  eq(t.vi.getState().phase, 'finalizing', '停止后进入 finalizing');
  await sleep(20);
  eq(t.vi.getState().phase, 'idle', '收尾后回到 idle');
  eq(sr.stopped, 1, '引擎被 stop 一次');
});

test('T3 去重：同一段 final 重复抛两次只落一次字', async function () {
  setup();
  var t = mkVI();
  await t.vi.start();
  var sr = FakeSR.last();
  sr.emitFinal('重复的一句话');
  sr.emitFinal('重复的一句话');
  eq(t.ev.final.length, 1, 'onFinal 只触发一次');
  eq(t.vi.getState().segments.length, 1, 'segments 只有一条');
  t.vi.destroy();
});

test('T4 静音自动 end：会话保持 recording 并自动重启引擎', async function () {
  setup();
  var t = mkVI();
  await t.vi.start();
  var sr = FakeSR.last();
  eq(sr.started, 1, '首次 start');

  sr.emitEnd();
  await sleep(30);
  eq(sr.started, 2, '自动重启后 start 次数为 2');
  eq(t.vi.getState().phase, 'recording', '重启期间仍是 recording，用户无感');
  eq(t.vi.getState().restarts, 1, 'restarts 计数 +1');
  t.vi.destroy();
});

test('T5 重启上限：超过 maxRestarts 后进入 error 并提示', async function () {
  setup();
  var t = mkVI({ maxRestarts: 2 });
  await t.vi.start();
  var sr = FakeSR.last();
  sr.emitEnd(); await sleep(25);
  sr.emitEnd(); await sleep(25);
  sr.emitEnd(); await sleep(25);
  eq(t.vi.getState().phase, 'error', '进入 error 终态');
  ok(t.ev.error.some(function (e) { return e.code === 'restart-limit'; }), '抛出 restart-limit');
  ok(t.ev.error[0].title.indexOf('中断') > -1, '错误标题可读');
});

test('T6 network 报错：降级为 MediaRecorder 且会话不中断', async function () {
  setup();
  var t = mkVI();
  await t.vi.start();
  var sr = FakeSR.last();
  sr.emitFinal('降级前说的话');
  sr.emitError('network');
  await sleep(30);

  eq(t.vi.getState().engineKind, 'recorder', '引擎切换为 recorder');
  eq(t.vi.getState().phase, 'recording', '会话仍在 recording');
  eq(t.vi.getState().degraded, true, 'degraded 标记');
  ok(t.ev.error.some(function (e) { return e.code === 'network' && !e.hard; }), '提示为软错误');
  eq(t.vi.getState().segments.length, 1, '降级前的文本保留');
  t.vi.destroy();
});

test('T7 permission-denied：进入 error 并给出可操作提示', async function () {
  var e = new Error('denied'); e.name = 'NotAllowedError';
  setup({ gum: function () { return Promise.reject(e); } });
  var t = mkVI();
  var started = await t.vi.start();
  eq(started, false, 'start 返回 false');
  eq(t.vi.getState().phase, 'error', '进入 error');
  var err = t.ev.error[0];
  eq(err.code, 'permission-denied', '错误码正确');
  ok(err.desc.indexOf('网站设置') > -1, '提示里包含具体修复路径');
  eq(err.hard, true, '标记为硬错误');
});

test('T8 停止时残留 interim 必须落字（避免"说了没落字"）', async function () {
  setup();
  var t = mkVI();
  await t.vi.start();
  var sr = FakeSR.last();
  sr.emitPartial('这句还没说完');
  t.vi.stop();
  eq(t.ev.final[0], '这句还没说完', '残留 interim 被当作 final 落下');
  await sleep(20);
  eq(t.vi.getState().phase, 'idle', '正常收尾');
});

test('T9 非安全上下文：直接拒绝，不申请麦克风', async function () {
  var gumCalled = false;
  setup({ secure: false, gum: function () { gumCalled = true; return Promise.resolve(mkStream()); } });
  var t = mkVI();
  await t.vi.start();
  eq(gumCalled, false, '未调用 getUserMedia');
  eq(t.ev.error[0].code, 'insecure-context', '错误码为 insecure-context');
});

test('T10 no-speech 容忍 3 次后才报错', async function () {
  setup();
  var t = mkVI();
  await t.vi.start();
  var sr = FakeSR.last();
  sr.emitError('no-speech');
  sr.emitError('no-speech');
  sr.emitError('no-speech');
  eq(t.ev.error.length, 0, '前三次静默容忍');
  eq(t.vi.getState().phase, 'recording', '仍在录音');
  sr.emitError('no-speech');
  eq(t.ev.error.length, 1, '第四次报错');
  eq(t.vi.getState().phase, 'error', '进入 error');
});

test('T11 授权期间取消：拿到流后不得再起引擎，且必须释放麦克风', async function () {
  var stream = mkStream();
  var resolveGum;
  setup({ gum: function () { return new Promise(function (r) { resolveGum = r; }); } });
  var t = mkVI();
  var p = t.vi.start();
  await sleep(5);
  eq(t.vi.getState().phase, 'requesting', '处于 requesting');
  t.vi.stop();
  eq(t.vi.getState().phase, 'idle', '没有引擎可 flush，直接回到 idle（不留 430ms 空等）');

  resolveGum(stream);
  await p;
  await sleep(20);
  eq(stream._track.stopped, true, '麦克风轨道被释放');
  eq(FakeSR.instances.length, 0, '没有创建识别引擎');
  eq(t.vi.getState().phase, 'idle', '最终回到 idle');
});

test('T12 无 Web Speech：直接走降级，注入 transcribe 后能产出文字', async function () {
  setup({ noWebSpeech: true });
  var t = mkVI({
    transcribe: function () { return Promise.resolve('服务端转译结果'); }
  });
  await t.vi.start();
  eq(t.vi.getState().engineKind, 'recorder', '选中 recorder 引擎');
  eq(FakeSR.instances.length, 0, '未创建 SpeechRecognition');
  t.vi.stop();
  await sleep(40);
  eq(t.ev.final[0], '服务端转译结果', '降级链路产出文字');
  eq(t.vi.getState().phase, 'idle', '收尾正常');
});

test('T13 未配置 ASR 且无 Web Speech：报 no-asr-endpoint 而不是静默失败', async function () {
  setup({ noWebSpeech: true });
  var t = mkVI();
  await t.vi.start();
  t.vi.stop();
  await sleep(40);
  ok(t.ev.error.some(function (e) { return e.code === 'no-asr-endpoint'; }), '明确报出未配置转译服务');
});

test('T14 麦克风被拔掉（track ended）：立即终止并提示', async function () {
  var stream = setup();
  var t = mkVI();
  await t.vi.start();
  stream._track.fireEnded();
  await sleep(10);
  eq(t.vi.getState().phase, 'error', '进入 error');
  eq(t.ev.error[0].code, 'track-ended', '错误码 track-ended');
});

test('T15 内嵌 WebView：跳过 SpeechRecognition，直接降级', async function () {
  setup({ ua: 'Mozilla/5.0 MicroMessenger/8.0.49' });
  var sup = VoiceInput.getSupport();
  eq(sup.inAppWebView, true, '识别为内置 WebView');
  eq(sup.realtime, false, '不认为可实时转译');
  var t = mkVI();
  await t.vi.start();
  eq(t.vi.getState().engineKind, 'recorder', '直接使用降级引擎');
  t.vi.destroy();
});

test('T16 iOS Safari：不自动重启，改为提示用户再点一次（避免死循环失败）', async function () {
  setup({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
  eq(VoiceInput.getSupport().needsGesturePerStart, true, '能力探测标记需手势重启');
  var t = mkVI();
  await t.vi.start();
  var sr = FakeSR.last();
  sr.emitEnd();
  await sleep(30);
  eq(sr.started, 1, '没有发起程序化重启');
  eq(t.vi.getState().phase, 'idle', '优雅收尾而非报错崩溃');
  eq(t.ev.error[0].code, 'needs-gesture', '提示"再点一次继续"');
});

test('T17 D1 回归：降级后旧引擎迟到的 onend 不得终止新会话', async function () {
  setup();
  var t = mkVI();
  await t.vi.start();
  var sr = FakeSR.last();
  sr.emitError('network');          // 触发降级，内部会 abort 旧引擎
  await sleep(60);                  // 等旧引擎的 onend 异步到达

  eq(t.vi.getState().phase, 'recording', '会话仍在 recording（旧 onend 已被代次隔离丢弃）');
  eq(t.vi.getState().engineKind, 'recorder', '仍是降级后的 recorder 引擎');
  var mr = FakeMR.instances[FakeMR.instances.length - 1];
  eq(mr.state, 'recording', '录音器仍在工作，没有被误停');
  t.vi.destroy();
});

test('T18 D2 回归：硬错误必须 abort 引擎（否则麦克风/识别不停）', async function () {
  var stream = setup();
  var t = mkVI();
  await t.vi.start();
  var sr = FakeSR.last();
  eq(sr.stopped, 0, '启动时未 abort');
  stream._track.fireEnded();        // 麦克风被拔掉
  await sleep(20);
  eq(t.vi.getState().phase, 'error', '进入 error');
  ok(sr.stopped > 0, '引擎被 abort（stopped=' + sr.stopped + '）');
});

test('T19 D3 回归：同一句话隔一段时间再说，必须落字而不是被去重吞掉', async function () {
  setup();
  var t = mkVI({ dedupeWindowMs: 40 });
  await t.vi.start();
  var sr = FakeSR.last();
  sr.emitFinal('好的');
  sr.emitFinal('好的');             // 同一突发内的重复 → 丢弃
  eq(t.vi.getState().segments.length, 1, '突发内重复被去重');
  await sleep(80);
  sr.emitFinal('好的');             // 用户隔了一会儿又说了一遍 → 必须保留
  eq(t.vi.getState().segments.length, 2, '超出去重窗口后正常落字');
  t.vi.destroy();
});

test('T20 D4 回归：ASR 请求超时必须中止并报 asr-timeout', async function () {
  var hangFetch = function (url, opts) {
    return new Promise(function (resolve, reject) {
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', function () {
          var e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      }
    });
  };
  setup({ noWebSpeech: true, fetch: hangFetch });
  var t = mkVI({ asrEndpoint: '/api/asr', asrTimeoutMs: 60 });
  await t.vi.start();
  t.vi.stop();
  await sleep(200);
  ok(t.ev.error.some(function (e) { return e.code === 'asr-timeout'; }),
    '超时被识别为 asr-timeout 而不是永久挂起');
  eq(t.vi.getState().phase, 'error', '会话收尾，不悬挂在 finalizing');
});

/* ---------------------------------------------------------------- 运行 */

(async function run() {
  console.log('voice-input 核心单元测试  v' + VoiceInput.version + '\n');
  for (var i = 0; i < tests.length; i++) {
    console.log(tests[i].name);
    try { await tests[i].fn(); }
    catch (e) { fail++; failures.push(tests[i].name + ' threw'); console.log('  \u2717 抛异常: ' + (e && e.message)); }
  }
  console.log('\n' + '-'.repeat(52));
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  if (fail) { console.log('失败项:'); failures.forEach(function (f) { console.log('  - ' + f); }); }
  process.exit(fail ? 1 : 0);
})();
