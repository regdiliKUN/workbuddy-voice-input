/**
 * useVoiceInput.js — React 适配层
 *
 * 把 src/voice-input.js 的命令式 API 包成声明式状态，组件只关心渲染。
 * 核心本身不碰 DOM，所以这里也不需要任何 ref 到 DOM 节点。
 *
 * 用法：
 *   const { phase, interim, segments, level, error, toggle, support } = useVoiceInput({
 *     lang: 'zh-CN',
 *     asrEndpoint: '/api/asr',
 *     onFinal: (text) => setValue(v => v + text),
 *   });
 *
 *   <button onClick={toggle} data-phase={phase}>...</button>
 *   <div className="ghost">{interim}</div>
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import VoiceInput from './voice-input.js';

export function useVoiceInput(options = {}) {
  const optsRef = useRef(options);
  optsRef.current = options;

  const viRef = useRef(null);
  const [phase, setPhase] = useState('idle');
  const [engineKind, setEngineKind] = useState(null);
  const [interim, setInterim] = useState('');
  const [segments, setSegments] = useState([]);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState(null);

  if (!viRef.current) {
    viRef.current = VoiceInput.create({
      lang: options.lang || 'zh-CN',
      asrEndpoint: options.asrEndpoint || '',
      transcribe: options.transcribe,
      maxDurationMs: options.maxDurationMs,
      maxRestarts: options.maxRestarts,
      audioConstraints: options.audioConstraints,

      onPartial: (t) => {
        setInterim(t);
        optsRef.current.onPartial && optsRef.current.onPartial(t);
      },
      onFinal: (t, segs) => {
        setSegments(segs);
        setInterim('');
        optsRef.current.onFinal && optsRef.current.onFinal(t, segs);
      },
      onState: (s) => {
        setPhase(s.phase);
        setEngineKind(s.engineKind);
        optsRef.current.onState && optsRef.current.onState(s);
      },
      onLevel: (v) => setLevel(v),
      onError: (e) => {
        setError(e);
        optsRef.current.onError && optsRef.current.onError(e);
      },
      onLog: (m) => {
        optsRef.current.onLog && optsRef.current.onLog(m);
      },
    });
  }

  useEffect(() => {
    return () => {
      // 卸载时必须释放麦克风，否则录音指示灯不灭。
      // 同时把 ref 置空：StrictMode 会挂载→卸载→再挂载，
      // 若保留已 destroy 的实例，重新挂载后 start() 会永远返回 false。
      if (viRef.current) {
        viRef.current.destroy();
        viRef.current = null;
      }
    };
  }, []);

  const start = useCallback(() => {
    setError(null);
    return viRef.current ? viRef.current.start() : Promise.resolve(false);
  }, []);

  const stop = useCallback(() => {
    if (viRef.current) viRef.current.stop();
  }, []);

  const toggle = useCallback(() => {
    if (!viRef.current) return Promise.resolve(false);
    if (viRef.current.getState().phase === 'recording') {
      viRef.current.stop();
      return Promise.resolve(false);
    }
    setError(null);
    return viRef.current.start();
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return {
    phase,
    engineKind,
    interim,
    segments,
    level,
    error,
    start,
    stop,
    toggle,
    clearError,
    getState: () => (viRef.current ? viRef.current.getState() : { phase: 'idle', segments: [], interim: '' }),
    support: VoiceInput.getSupport(),
  };
}

export default useVoiceInput;
