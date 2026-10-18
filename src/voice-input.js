/**
 * voice-input.js — 框架无关的语音输入核心
 *
 * 设计要点：
 * 1) 不碰 DOM：所有输出通过回调（onPartial / onFinal / onState / onError / onLevel）暴露，
 *    因此可以在 Node 里用桩对象做单元测试，UI 层（原生 / React / Vue）各自渲染。
 * 2) 双引擎：Web Speech（实时 interim）与 MediaRecorder（降级，整段音频送 ASR），
 *    对外暴露同一组 start/stop/abort，上层无需关心用的是哪个。
 * 3) 会话隔离：每次 start 递增 sessionId，所有异步回调校验 token，
 *    避免"上一轮的 onend 把新一轮弄停"这类竞态。
 *
 * 用法：
 *   const vi = VoiceInput.create({
 *     lang: 'zh-CN',
 *     asrEndpoint: '/api/asr',
 *     onPartial: t => showGhost(t),
 *     onFinal:   t => appendToInput(t),
 *     onError:   e => showBanner(e.title, e.desc, e.recoverable),
 *   });
 *   button.onclick = () => vi.toggle();
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  } else {
    root.VoiceInput = factory(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var VERSION = '1.0.0';
  var noop = function () {};

  /* ---------------------------------------------------------------- 错误表 */

  var ERRORS = {
    'insecure-context': {
      title: '需要 HTTPS 环境', hard: true, retry: false,
      desc: '麦克风只在安全上下文可用。请用 https:// 或 localhost 访问，不要直接用 file:// 或 http:// 内网 IP。'
    },
    'permission-denied': {
      title: '麦克风权限被拒绝', hard: true, retry: false,
      desc: '浏览器已记住拒绝结果，需要手动改回：地址栏左侧锁图标 → 网站设置 → 麦克风 → 允许，然后刷新页面。'
    },
    'service-not-allowed': {
      title: '浏览器禁止了语音识别', hard: true, retry: false,
      desc: '可能被企业策略或隐私设置禁用，可在 chrome://settings/content/microphone 检查。'
    },
    'no-device': {
      title: '没有找到麦克风', hard: true, retry: true,
      desc: '请插入或启用录音设备后重试。'
    },
    'device-busy': {
      title: '麦克风被占用', hard: true, retry: true,
      desc: '其他应用（会议、录屏、通话）可能正在使用麦克风，关闭后再试。'
    },
    'track-ended': {
      title: '录音设备已断开', hard: true, retry: true,
      desc: '麦克风被拔出或被系统抢占，已结束本次会话。'
    },
    'unsupported': {
      title: '浏览器不支持录音', hard: true, retry: false,
      desc: '请使用 Chrome / Edge / Safari 的较新版本，或在系统浏览器中打开。'
    },
    'no-engine': {
      title: '没有可用的转译通道', hard: true, retry: false,
      desc: '当前浏览器既无 Web Speech，也无法创建 MediaRecorder。'
    },
    'language-not-supported': {
      title: '语言不受支持', hard: true, retry: true,
      desc: '当前引擎不支持该语言，可尝试切换到系统默认语言。'
    },
    'no-asr-endpoint': {
      title: '未配置转译服务', hard: true, retry: true,
      desc: '录音已保留，可下载试听。配置 asrEndpoint 后可自动转译。'
    },
    'asr-failed': {
      title: '转译服务暂时不可用', hard: false, retry: true,
      desc: '已保留已确认的文字。可稍后重试，或检查网络代理是否拦截了识别服务。'
    },
    'asr-timeout': {
      title: '转译超时', hard: false, retry: true,
      desc: '服务端在限定时间内没有返回结果，已取消本次请求。已确认的文字保留，可重试。'
    },
    'recorder-error': {
      title: '录音器异常', hard: true, retry: true,
      desc: '录音进程出错，请重试。'
    },
    'start-failed': {
      title: '无法启动识别', hard: true, retry: true,
      desc: '识别引擎启动失败，请重试。'
    },
    'restart-limit': {
      title: '中断过于频繁', hard: true, retry: true,
      desc: '识别服务反复中断，可能是网络不稳。已确认的文字均已保留。'
    },
    'mic-unknown': {
      title: '麦克风访问失败', hard: true, retry: true,
      desc: '未能打开麦克风，请重试或检查系统声音设置。'
    },
    'network': {
      title: '实时转译中断', hard: false, retry: true,
      desc: '识别服务网络异常，已切换为录音缓存模式，剩余语音将在结束后统一转译。'
    },
    'no-speech': {
      title: '没有听到声音', hard: false, retry: true,
      desc: '请确认麦克风没有被静音，或换个离嘴更近的位置再试。'
    },
    'needs-gesture': {
      title: '请再点一次继续', hard: false, retry: true,
      desc: '当前浏览器（iOS Safari）要求每次启动识别都由点击触发。已确认的文字都保留了，点麦克风可继续下一句。'
    },
    'aborted': {
      title: '识别被中止', hard: false, retry: true,
      desc: '识别被系统中止，已结束本次会话。'
    }
  };

  /* ---------------------------------------------------------------- 工具 */

  function mkErr(code, detail) {
    var e = ERRORS[code] || { title: '语音输入失败', hard: true, retry: true, desc: '错误码：' + code };
    return {
      code: code,
      title: e.title,
      desc: e.desc,
      hard: !!e.hard,
      retry: !!e.retry,
      detail: detail || ''
    };
  }

  function isInAppWebView() {
    var ua = (root.navigator && root.navigator.userAgent) || '';
    return /MicroMessenger|wxwork|QQ\/|Weibo|AlipayClient|DingTalk|Lark/i.test(ua);
  }

  // iOS Safari 上 SpeechRecognition.start() 必须由用户手势触发，
  // 程序化重启会失败（并可能直接把会话打挂），因此不能走自动重启。
  function isIOSSafari() {
    var nav = root.navigator || {};
    var ua = nav.userAgent || '';
    var iOS = /iPad|iPhone|iPod/.test(ua) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
    var safari = /Safari/.test(ua) && !/Chrome|CriOS|FxiOS|Edg|OPR/i.test(ua);
    return iOS && safari;
  }

  function raf(cb) {
    if (typeof root.requestAnimationFrame === 'function') return root.requestAnimationFrame(cb);
    return setTimeout(function () { cb(Date.now()); }, 16);
  }
  function caf(id) {
    if (typeof root.cancelAnimationFrame === 'function') return root.cancelAnimationFrame(id);
    clearTimeout(id);
  }

  function pickMime() {
    var MR = root.MediaRecorder;
    if (!MR || !MR.isTypeSupported) return '';
    var list = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    for (var i = 0; i < list.length; i++) {
      if (MR.isTypeSupported(list[i])) return list[i];
    }
    return '';
  }

  /* ---------------------------------------------------------------- 能力探测 */

  function getSupport() {
    var nav = root.navigator || {};
    var hasGUM = !!(nav.mediaDevices && nav.mediaDevices.getUserMedia);
    var hasWS = !!(root.SpeechRecognition || root.webkitSpeechRecognition);
    var hasMR = !!root.MediaRecorder;
    var inApp = isInAppWebView();
    return {
      secureContext: !!root.isSecureContext,
      hasGetUserMedia: hasGUM,
      hasWebSpeech: hasWS,
      hasMediaRecorder: hasMR,
      inAppWebView: inApp,
      // 内置 WebView 里的 SpeechRecognition 多半是空壳，不能信
      realtime: hasWS && hasGUM && !inApp,
      canFallback: hasMR && hasGUM,
      any: hasGUM && (hasWS || hasMR),
      needsGesturePerStart: isIOSSafari()
    };
  }

  /* ---------------------------------------------------------------- 核心 */

  function create(opts) {
    var o = {};
    var k;
    var DEFAULTS = {
      lang: 'zh-CN',
      maxDurationMs: 5 * 60 * 1000,
      finalGraceMs: 900,
      maxRestarts: 8,
      noSpeechRetries: 3,
      restartDelayMs: 180,
      dedupeWindowMs: 600,
      asrTimeoutMs: 20000,
      audioConstraints: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      },
      asrEndpoint: '',
      transcribe: null,
      preferRealtime: true,
      onPartial: noop,
      onFinal: noop,
      onState: noop,
      onError: noop,
      onLevel: noop,
      onLog: noop
    };
    for (k in DEFAULTS) o[k] = DEFAULTS[k];
    if (opts) for (k in opts) if (opts[k] !== undefined) o[k] = opts[k];

    var S = {
      phase: 'idle',
      session: 0,
      engineKind: null,
      engine: null,
      stream: null,
      audioCtx: null,
      rafId: 0,
      timerId: 0,
      startedAt: 0,
      shouldRestart: false,
      restarts: 0,
      noSpeech: 0,
      stoppedByUser: false,
      degraded: false,
      segments: [],
      interim: '',
      lastFinal: '',
      lastFinalAt: 0,
      engineGen: 0,
      asrAbort: null,
      lastError: null,
      destroyed: false
    };

    function log(msg) {
      try { o.onLog(msg); } catch (e) {}
    }

    function setPhase(p) {
      if (S.phase === p) return;
      var prev = S.phase;
      S.phase = p;
      try { o.onState({ phase: p, prev: prev, engineKind: S.engineKind, degraded: S.degraded }); } catch (e) {}
    }

    function alive(tok) {
      return tok === S.session && !S.destroyed;
    }

    function emitPartial(t) {
      S.interim = t || '';
      try { o.onPartial(S.interim); } catch (e) {}
    }

    function emitFinal(t) {
      var text = (t || '').trim();
      if (!text) return;
      // 去重：部分实现会把同一段 final 在同一事件突发里重复抛两次。
      // 只挡时间窗口内的重复，否则用户连说两句"好的"会被吞掉第二句。
      var now = Date.now();
      if (text === S.lastFinal && now - S.lastFinalAt < o.dedupeWindowMs) {
        log('drop duplicate final');
        return;
      }
      S.lastFinal = text;
      S.lastFinalAt = now;
      S.segments.push({ text: text, ts: Date.now() });
      S.interim = '';
      try { o.onFinal(text, S.segments.slice()); } catch (e) {}
      try { o.onPartial(''); } catch (e) {}
      log('final(' + text.length + ')');
    }

    /* ---------- 电平表 ---------- */
    function startMeter(stream) {
      var AC = root.AudioContext || root.webkitAudioContext;
      if (!AC) return;
      try {
        S.audioCtx = new AC();
        // iOS 必须在用户手势的调用栈里 resume
        if (S.audioCtx.state === 'suspended' && S.audioCtx.resume) S.audioCtx.resume();
        var src = S.audioCtx.createMediaStreamSource(stream);
        var an = S.audioCtx.createAnalyser();
        an.fftSize = 1024;
        an.smoothingTimeConstant = 0.55;
        src.connect(an);
        var buf = new Float32Array(an.fftSize);
        var loop = function () {
          an.getFloatTimeDomainData(buf);
          var sum = 0, i;
          for (i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          var rms = Math.sqrt(sum / buf.length);
          var db = 20 * Math.log10(rms + 1e-8);
          var pct = Math.max(0, Math.min(1, (db + 62) / 62));
          try { o.onLevel(pct); } catch (e) {}
          S.rafId = raf(loop);
        };
        loop();
      } catch (e) {
        log('meter unavailable: ' + e.message);
      }
    }

    function stopMeter() {
      if (S.rafId) { caf(S.rafId); S.rafId = 0; }
      try { o.onLevel(0); } catch (e) {}
      if (S.audioCtx) {
        try { S.audioCtx.close(); } catch (e) {}
        S.audioCtx = null;
      }
    }

    /* ---------- 时长看门狗 ---------- */
    function startTimer(tok) {
      S.startedAt = Date.now();
      S.timerId = setInterval(function () {
        if (!alive(tok)) return;
        if (Date.now() - S.startedAt > o.maxDurationMs) {
          log('max duration reached, auto stop');
          stop();
        }
      }, 500);
    }
    function stopTimer() {
      if (S.timerId) { clearInterval(S.timerId); S.timerId = 0; }
    }

    /* ---------- 麦克风 ---------- */
    function mapMicError(err) {
      var n = (err && err.name) || '';
      if (n === 'NotAllowedError' || n === 'PermissionDeniedError' || n === 'SecurityError') return 'permission-denied';
      if (n === 'NotFoundError' || n === 'DevicesNotFoundError') return 'no-device';
      if (n === 'NotReadableError' || n === 'TrackStartError') return 'device-busy';
      if (n === 'OverconstrainedError') return 'device-busy';
      if (n === 'AbortError') return 'aborted';
      return 'mic-unknown';
    }

    function ensureMic(tok) {
      if (!root.isSecureContext) return Promise.reject(mkErr('insecure-context'));
      var nav = root.navigator || {};
      if (!nav.mediaDevices || !nav.mediaDevices.getUserMedia) return Promise.reject(mkErr('unsupported'));
      return nav.mediaDevices.getUserMedia({ audio: o.audioConstraints }).then(function (stream) {
        if (!alive(tok)) {
          // 会话在授权过程中已被取消，别把麦克风漏掉
          stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
          throw mkErr('aborted');
        }
        return stream;
      }, function (err) {
        throw mkErr(mapMicError(err), err && err.message);
      });
    }

    function watchTracks(stream, tok) {
      stream.getAudioTracks().forEach(function (t) {
        t.addEventListener('ended', function () {
          if (!alive(tok) || S.phase !== 'recording') return;
          log('audio track ended');
          fail(mkErr('track-ended'), tok);
        });
      });
    }

    function releaseStream() {
      if (!S.stream) return;
      S.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
      S.stream = null;
    }

    /**
     * 引擎代次隔离。
     * 降级时我们会 abort 旧引擎，而 abort() 会异步触发 onend——如果不做代次校验，
     * 这个迟到的 onend 会把刚建好的新引擎当成"自己结束了"，直接把会话收掉。
     * 每次创建引擎回调都递增 gen，只有当前代次的事件才被处理。
     */
    function makeCallbacks(tok) {
      var gen = ++S.engineGen;
      function live() { return alive(tok) && gen === S.engineGen; }
      return {
        partial: function (t) { if (live()) emitPartial(t); },
        final: function (t) { if (live()) emitFinal(t); },
        error: function (e) { if (live()) handleEngineError(e, tok); },
        end: function () { if (live()) handleEngineEnd(tok); }
      };
    }

    /* ---------- 引擎 A：Web Speech ---------- */
    function makeWebSpeechEngine(cb) {
      var SR = root.SpeechRecognition || root.webkitSpeechRecognition;
      if (!SR) return null;
      var rec;
      try { rec = new SR(); } catch (e) { return null; }
      rec.lang = o.lang;
      rec.continuous = !!o.continuous;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onstart = function () { log('ws started'); };

      rec.onresult = function (ev) {
        var interim = '';
        for (var i = ev.resultIndex; i < ev.results.length; i++) {
          var r = ev.results[i];
          var t = (r[0] && r[0].transcript) || '';
          if (r.isFinal) cb.final(t);
          else interim += t;
        }
        if (interim) cb.partial(interim);
      };

      rec.onerror = function (ev) {
        cb.error(mkErr(ev.error || 'start-failed', ev.message));
      };

      rec.onend = function () { cb.end(); };

      return {
        kind: 'webspeech',
        start: function () {
          return new Promise(function (resolve, reject) {
            try { rec.start(); resolve(); }
            catch (e) {
              if (e && e.name === 'InvalidStateError') { resolve(); return; }
              reject(mkErr('start-failed', e && e.message));
            }
          });
        },
        stop: function () { try { rec.stop(); } catch (e) {} },
        abort: function () { try { rec.abort(); } catch (e) {} }
      };
    }

    /* ---------- 引擎 B：MediaRecorder 降级 ---------- */
    function makeRecorderEngine(stream, cb) {
      if (!root.MediaRecorder) return null;
      var mime = pickMime();
      var mr;
      try {
        mr = new root.MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      } catch (e) {
        return null;
      }
      var chunks = [];
      var discard = false; // abort 时丢弃音频，不要再触发一次转译
      mr.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      mr.onerror = function (e) { cb.error(mkErr('recorder-error', e.error && e.error.message)); };
      mr.onstop = function () {
        if (discard) { cb.end(); return; }
        var blob = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
        log('recorded ' + Math.round(blob.size / 1024) + 'KB');
        transcribe(blob).then(function (text) {
          if (text) cb.final(text);
        }, function (err) {
          cb.error(err);
        }).then(function () {
          cb.end();
        });
      };
      return {
        kind: 'recorder',
        start: function () {
          return new Promise(function (resolve, reject) {
            try { mr.start(250); resolve(); }
            catch (e) { reject(mkErr('recorder-error', e.message)); }
          });
        },
        stop: function () { try { if (mr.state !== 'inactive') mr.stop(); } catch (e) {} },
        abort: function () {
          discard = true;
          try { if (mr.state !== 'inactive') mr.stop(); } catch (e) {}
        }
      };
    }

    // 转译：优先用调用方注入的 transcribe，其次用 asrEndpoint，最后只能保留音频
    function transcribe(blob) {
      if (typeof o.transcribe === 'function') {
        return Promise.resolve().then(function () { return o.transcribe(blob, o.lang); }).then(function (r) {
          var t = typeof r === 'string' ? r : (r && (r.text || r.result)) || '';
          if (!t) throw mkErr('asr-failed', 'empty result');
          return t;
        }, function (e) {
          throw mkErr('asr-failed', (e && (e.message || e.code)) || '');
        });
      }
      if (!o.asrEndpoint) return Promise.reject(mkErr('no-asr-endpoint'));
      emitPartial('正在转译…');
      var fd = new FormData();
      fd.append('audio', blob, 'speech.' + (blob.type.indexOf('mp4') > -1 ? 'mp4' : 'webm'));
      fd.append('lang', o.lang);

      // 必须带超时和取消：服务端挂住时 fetch 会永远 pending，
      // 迟到的结果会被插进已经结束（甚至新一轮）的输入框。
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      S.asrAbort = ctrl;
      var timedOut = false;
      var tid = setTimeout(function () {
        timedOut = true;
        if (ctrl) { try { ctrl.abort(); } catch (e) {} }
      }, o.asrTimeoutMs);

      function done() {
        clearTimeout(tid);
        if (S.asrAbort === ctrl) S.asrAbort = null;
      }

      return fetch(o.asrEndpoint, {
        method: 'POST',
        body: fd,
        signal: ctrl ? ctrl.signal : undefined
      }).then(function (r) {
        if (!r.ok) throw mkErr('asr-failed', 'http ' + r.status);
        return r.json();
      }).then(function (data) {
        var t = (data && (data.text || data.result)) || '';
        if (!t) throw mkErr('asr-failed', 'empty result');
        return t;
      }).then(function (t) {
        done();
        emitPartial('');
        return t;
      }, function (e) {
        done();
        emitPartial('');
        if (timedOut) throw mkErr('asr-timeout');
        if (e && e.code) throw e;
        throw mkErr('asr-failed', (e && e.message) || 'network');
      });
    }

    /* ---------- 会话生命周期 ---------- */

    function start() {
      if (S.destroyed) return Promise.resolve(false);
      if (S.phase === 'requesting' || S.phase === 'recording' || S.phase === 'finalizing') {
        return Promise.resolve(false);
      }
      var sup = getSupport();
      if (!sup.any) {
        fail(mkErr(!sup.hasGetUserMedia ? (root.isSecureContext ? 'unsupported' : 'insecure-context') : 'no-engine'), S.session);
        return Promise.resolve(false);
      }

      S.session++;
      var tok = S.session;
      S.restarts = 0;
      S.noSpeech = 0;
      S.stoppedByUser = false;
      S.degraded = false;
      S.segments = [];
      S.interim = '';
      S.lastFinal = '';
      S.lastError = null;
      S.engineKind = null;
      setPhase('requesting');

      return ensureMic(tok).then(function (stream) {
        // 用户在授权弹窗期间就点了停止：此时 phase 已变成 finalizing，不能再起引擎
        if (!alive(tok) || S.phase !== 'requesting') {
          stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
          return false;
        }
        S.stream = stream;
        watchTracks(stream, tok);
        startMeter(stream);

        var cb = makeCallbacks(tok);

        var eng = null;
        if (o.preferRealtime && sup.realtime) {
          eng = makeWebSpeechEngine(cb);
        }
        if (!eng && sup.canFallback) {
          eng = makeRecorderEngine(stream, cb);
        }
        if (!eng && sup.hasWebSpeech) {
          eng = makeWebSpeechEngine(cb);
        }
        if (!eng) {
          fail(mkErr('no-engine'), tok);
          return false;
        }

        S.engine = eng;
        S.engineKind = eng.kind;
        S.shouldRestart = true;

        return eng.start().then(function () {
          if (!alive(tok)) return false;
          setPhase('recording');
          startTimer(tok);
          log('session start, engine=' + eng.kind);
          return true;
        }, function (e) {
          fail(e, tok);
          return false;
        });
      }, function (e) {
        fail(e, tok);
        return false;
      });
    }

    function handleEngineEnd(tok) {
      // 引擎自己结束了：静音超时 / 系统回收 / 用户停止
      if (S.shouldRestart && S.phase === 'recording') {
        // iOS Safari 无法程序化重启：优雅收尾并引导用户再点一次，而不是死循环失败
        if (getSupport().needsGesturePerStart) {
          log('iOS Safari 需手势重启，改为等待用户点击');
          finish(tok);
          notifyError(mkErr('needs-gesture'));
          return;
        }
        if (S.restarts >= o.maxRestarts) {
          log('restart limit hit');
          fail(mkErr('restart-limit'), tok);
          return;
        }
        S.restarts++;
        log('auto restart #' + S.restarts);
        // 关键：不要在 onend 里同步 start，部分实现会抛 InvalidStateError
        setTimeout(function () {
          if (!alive(tok) || S.phase !== 'recording' || !S.engine || !S.shouldRestart) return;
          S.engine.start().catch(function (err) {
            log('restart failed: ' + err.code);
            fail(err, tok);
          });
        }, o.restartDelayMs);
        return;
      }
      finish(tok);
    }

    function handleEngineError(e, tok) {
      log('engine error: ' + e.code);

      if (e.code === 'no-speech') {
        S.noSpeech++;
        if (S.noSpeech <= o.noSpeechRetries) {
          log('no-speech ' + S.noSpeech + '/' + o.noSpeechRetries + ', keep listening');
          return;
        }
        fail(e, tok);
        return;
      }

      if (e.code === 'aborted') {
        if (S.stoppedByUser) return;
        finish(tok);
        return;
      }

      // 网络类：降级成录音模式，别丢用户已经说的话
      if (e.code === 'network') {
        if (S.engineKind === 'webspeech' && !S.degraded && S.stream) {
          S.degraded = true;
          degradeToRecorder(tok, e);
          return;
        }
        fail(e, tok);
        return;
      }

      fail(e, tok);
    }

    function degradeToRecorder(tok, cause) {
      log('degrade -> MediaRecorder');
      // 先 abort 旧引擎再建新引擎：makeCallbacks 会递增代次，
      // 旧引擎随后异步抛出的 onend 因代次不匹配被丢弃（否则会把新会话直接收掉）
      try { if (S.engine) S.engine.abort(); } catch (e) {}
      S.engine = null;
      var cb = makeCallbacks(tok);
      cb.error = function (e) { if (alive(tok)) { finish(tok); notifyError(e); } };
      cb.end = function () { if (alive(tok)) finish(tok); };
      var eng = makeRecorderEngine(S.stream, cb);
      if (!eng) { finish(tok); notifyError(mkErr('no-engine')); return; }
      S.engineKind = 'recorder';
      S.engine = eng;
      S.shouldRestart = false;
      eng.start().then(function () {
        notifyError(cause); // 提示"已切换为录音模式"，但会话继续
      }, function () {
        finish(tok);
        notifyError(mkErr('no-engine'));
      });
    }

    function stop() {
      if (S.destroyed) return;
      if (S.phase !== 'recording' && S.phase !== 'requesting') return;
      var wasRequesting = S.phase === 'requesting';
      S.stoppedByUser = true;
      S.shouldRestart = false;
      stopTimer();
      setPhase('finalizing');

      // 收尾：把残留 interim 当作一句落下，避免"说了但没落字"
      if (S.interim.trim()) {
        var rest = S.interim;
        S.interim = '';
        emitFinal(rest);
      }

      var tok = S.session;
      if (S.engine) S.engine.stop();

      // 还在等授权、压根没有引擎：没什么可 flush 的，立刻收尾
      if (wasRequesting && !S.engine) {
        finish(tok);
        return;
      }

      // 看门狗：只对 webspeech 生效（它的 onend 有概率不触发）。
      // recorder 的收尾由 transcribe 的超时兜底，否则转译慢于 finalGraceMs 时会被提前收掉。
      if (S.engineKind === 'webspeech') {
        setTimeout(function () {
          if (alive(tok) && S.phase === 'finalizing') {
            log('finalize timeout, force finish');
            finish(tok);
          }
        }, o.finalGraceMs + 400);
      }
    }

    function finish(tok) {
      if (tok !== undefined && tok !== S.session) return;
      if (S.phase === 'idle' || S.phase === 'error') {
        releaseStream();
        stopMeter();
        stopTimer();
        S.engine = null; // 别留下死引擎引用，否则后续 stop() 会对它调用 stop()
        return;
      }
      S.shouldRestart = false;
      stopTimer();
      stopMeter();
      releaseStream();
      S.engine = null;
      setPhase('idle');
    }

    function fail(e, tok) {
      if (tok !== undefined && tok !== S.session) return;
      S.shouldRestart = false;
      // 必须 abort：SpeechRecognition 有自己的采集通道，只释放我们的 stream
      // 并不能保证它停止监听（表现为麦克风指示灯不灭）
      try { if (S.engine) S.engine.abort(); } catch (err) {}
      S.engineGen++; // 让这个引擎随后抛出的任何回调失效
      stopTimer();
      stopMeter();
      releaseStream();
      S.engine = null;
      S.interim = '';
      S.lastError = e;
      setPhase('error');
      notifyError(e);
    }

    function notifyError(e) {
      S.lastError = e;
      try { o.onError(e, { phase: S.phase, engineKind: S.engineKind, segments: S.segments.slice() }); } catch (err) {}
    }

    function destroy() {
      S.destroyed = true;
      S.shouldRestart = false;
      try { if (S.engine) S.engine.abort(); } catch (e) {}
      if (S.asrAbort) { try { S.asrAbort.abort(); } catch (e) {} S.asrAbort = null; }
      S.engineGen++;
      stopTimer();
      stopMeter();
      releaseStream();
      S.engine = null;
      S.session++;
      S.phase = 'idle';
    }

    function getState() {
      return {
        phase: S.phase,
        engineKind: S.engineKind,
        degraded: S.degraded,
        interim: S.interim,
        segments: S.segments.slice(),
        elapsedMs: S.startedAt && S.phase === 'recording' ? Date.now() - S.startedAt : 0,
        restarts: S.restarts,
        lastError: S.lastError
      };
    }

    return {
      version: VERSION,
      start: start,
      stop: stop,
      toggle: function () { return S.phase === 'recording' ? (stop(), Promise.resolve(false)) : start(); },
      destroy: destroy,
      getState: getState,
      getSupport: getSupport
    };
  }

  return {
    version: VERSION,
    create: create,
    getSupport: getSupport,
    ERRORS: ERRORS,
    isInAppWebView: isInAppWebView
  };
});
