**简体中文** | [English](README.en.md) | [日本語](README.ja.md)

# WorkBuddy 语音输入

按一下热键，说话，识别出的文字自动粘贴到当前光标所在的窗口。为 WorkBuddy 输入框做的语音输入小工具，也可以单独当成网页语音输入组件使用。

仓库里有两部分：

| 部分 | 位置 | 作用 |
| --- | --- | --- |
| 语音输入小窗 | `dictate/` | Windows 小工具：`Ctrl+Alt+V` 弹出小窗，边说边显示文字，按回车把文字粘贴到原来的窗口 |
| 语音输入组件 | `src/` | 框架无关的语音输入核心（`voice-input.js`）+ React 适配层（`useVoiceInput.js`）+ 降级用的转写接口（`asr-server.mjs`） |

## 语音输入小窗（Windows）

需要：Windows 10/11、Node.js 18 以上、Chrome 或 Edge。

```powershell
cd dictate
powershell -ExecutionPolicy Bypass -File install.ps1
```

安装脚本做两件事：

1. 在桌面创建「Voice Input (WorkBuddy)」快捷方式，并绑定全局热键 **Ctrl+Alt+V**（热键由 Windows 资源管理器负责，不需要常驻程序监听）。
2. 在「启动」文件夹放一个快捷方式，开机时隐藏启动本地服务（`serve.vbs`），第一次按热键就能马上出窗口。

用法：

1. 把光标放到要输入的地方（例如 WorkBuddy 的输入框）。
2. 按 **Ctrl+Alt+V**，弹出小窗后直接说话，识别结果实时显示。
3. 按 **回车**：小窗关闭，文字写入剪贴板并自动粘贴（模拟 `Ctrl+V`）到原来的窗口。
4. 自动粘贴失败时文字仍在剪贴板里，小窗会提示你手动粘贴。

卸载：删除安装脚本最后打印的两个快捷方式即可。

本地服务只监听 `127.0.0.1:8790`（可用环境变量 `DICTATE_PORT` 修改），不对外开放。小窗默认按简体中文（`zh-CN`）识别。

## 语音输入组件（网页）

`src/voice-input.js` 不碰 DOM，所有输出都通过回调给出，可以接到原生页面、React、Vue 上：

```js
const vi = VoiceInput.create({
  lang: 'zh-CN',
  asrEndpoint: '/api/asr',
  onPartial: t => showGhost(t),     // 实时的中间结果
  onFinal:   t => appendToInput(t), // 确定的结果
  onError:   e => showBanner(e.title, e.desc, e.recoverable),
});
button.onclick = () => vi.toggle();
```

- **双引擎**：优先用浏览器的 Web Speech（边说边出字）；不支持的浏览器自动降级为 MediaRecorder 录整段音频，再交给 `/api/asr` 转写。
- **会话隔离**：每次开始都换一个会话号，异步回调都会校验，避免「上一轮的结束事件把新一轮关掉」这类竞态。
- **完整的错误处理**：需要 HTTPS、权限被拒绝、找不到麦克风、麦克风被占用、设备断开等情况都有中文标题、说明和能否重试的标记。

React 用法见 `src/useVoiceInput.js` 文件头的示例，完整演示页是 `voice-input-demo.html`。

### 降级转写接口

```bash
node src/asr-server.mjs                          # 默认 8787；没配置转写服务时返回 501
ASR_PROVIDER=mock node src/asr-server.mjs        # 演示模式，返回固定文字，方便联调
OPENAI_API_KEY=sk-xxx node src/asr-server.mjs    # 用 OpenAI Whisper 转写
ASR_URL=https://your-asr/transcribe node src/asr-server.mjs  # 转发到自己的转写服务
```

接口：`POST /api/asr`（`multipart/form-data`：`audio=<文件>`、`lang=<语言>`），成功返回 `{ text, provider, ms }`，失败返回 `{ error, message }`。单个音频上限 25 MB。

## 测试

```bash
node test/unit.cjs     # 单元测试：用桩对象模拟 SpeechRecognition / MediaRecorder / getUserMedia，不需要浏览器
node test/e2e.cjs      # 浏览器端到端（本机 Chrome + 假麦克风），需要先用 ASR_PROVIDER=mock 启动 asr-server
node test/widget.cjs   # 小窗端到端（真实 --app= 窗口），走 ?dry=1 只写剪贴板、不模拟按键
```

`e2e.cjs` 和 `widget.cjs` 需要 `playwright-core`，脚本里写的是作者本机的路径，在别的电脑上运行前请改成你自己的安装位置。

## 许可

[AGPL-3.0](LICENSE)
