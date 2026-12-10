[简体中文](README.md) | **English** | [日本語](README.ja.md)

# WorkBuddy Voice Input

Press a hotkey, speak, and the recognised text is pasted automatically into the window where your cursor is. A small voice-input tool made for the WorkBuddy input box; it can also be used on its own as a web voice-input component.

The repository has two parts:

| Part | Location | Purpose |
| --- | --- | --- |
| Voice input widget | `dictate/` | Windows tool: `Ctrl+Alt+V` pops up a small window that shows text as you speak; press Enter to paste it into the original window |
| Voice input component | `src/` | Framework-independent voice input core (`voice-input.js`) + React adapter (`useVoiceInput.js`) + fallback transcription endpoint (`asr-server.mjs`) |

> **Note:** the widget recognises Simplified Chinese (`zh-CN`) by default and its messages are in Chinese. The component's language is set with the `lang` option (e.g. `en-US`, `ja-JP`), subject to what the browser's speech recognition supports.

## Voice input widget (Windows)

Requires: Windows 10/11, Node.js 18+, Chrome or Edge.

```powershell
cd dictate
powershell -ExecutionPolicy Bypass -File install.ps1
```

The install script does two things:

1. Creates a "Voice Input (WorkBuddy)" shortcut on the desktop bound to the global hotkey **Ctrl+Alt+V** (Windows Explorer owns the hotkey, so no resident program is needed to watch it).
2. Puts a shortcut in the Startup folder that starts the local server hidden at log-on (`serve.vbs`), so the window appears instantly on the first hotkey press.

Usage:

1. Put the cursor where you want to type (e.g. the WorkBuddy input box).
2. Press **Ctrl+Alt+V**; when the small window opens, just speak, and the result appears live.
3. Press **Enter**: the window closes, and the text is written to the clipboard and pasted automatically (simulating `Ctrl+V`) into the original window.
4. If automatic pasting fails, the text is still on the clipboard and the window tells you to paste it manually.

Uninstall: delete the two shortcuts printed at the end of the install script.

The local server only listens on `127.0.0.1:8790` (change it with the `DICTATE_PORT` environment variable) and is not exposed externally.

## Voice input component (web)

`src/voice-input.js` never touches the DOM; all output goes through callbacks, so it can be wired into plain pages, React or Vue:

```js
const vi = VoiceInput.create({
  lang: 'zh-CN',
  asrEndpoint: '/api/asr',
  onPartial: t => showGhost(t),     // live interim result
  onFinal:   t => appendToInput(t), // final result
  onError:   e => showBanner(e.title, e.desc, e.recoverable),
});
button.onclick = () => vi.toggle();
```

- **Two engines**: browser Web Speech first (text appears as you speak); browsers without it fall back automatically to recording the whole clip with MediaRecorder and sending it to `/api/asr` for transcription.
- **Session isolation**: each start gets a new session number, and every async callback checks it, avoiding races like "the previous round's end event stops the new round".
- **Complete error handling**: HTTPS required, permission denied, no microphone, microphone busy, device disconnected and more each have a title, description and whether a retry is possible (messages are in Chinese).

See the example at the top of `src/useVoiceInput.js` for React usage; the full demo page is `voice-input-demo.html`.

### Fallback transcription endpoint

```bash
node src/asr-server.mjs                          # default 8787; returns 501 when no transcription provider is configured
ASR_PROVIDER=mock node src/asr-server.mjs        # demo mode, returns fixed text for integration testing
OPENAI_API_KEY=sk-xxx node src/asr-server.mjs    # transcribe with OpenAI Whisper
ASR_URL=https://your-asr/transcribe node src/asr-server.mjs  # forward to your own transcription service
```

Endpoint: `POST /api/asr` (`multipart/form-data`: `audio=<file>`, `lang=<language>`); success returns `{ text, provider, ms }`, failure returns `{ error, message }`. Maximum 25 MB per audio clip.

## Tests

```bash
node test/unit.cjs     # unit tests: stubs simulate SpeechRecognition / MediaRecorder / getUserMedia, no browser needed
node test/e2e.cjs      # browser end-to-end (local Chrome + fake microphone); start asr-server with ASR_PROVIDER=mock first
node test/widget.cjs   # widget end-to-end (real --app= window), using ?dry=1 to only write the clipboard without simulating keys
```

`e2e.cjs` and `widget.cjs` need `playwright-core`; the scripts contain the author's local path, so change it to your own install location before running on another PC.

## License

[AGPL-3.0](LICENSE)
