[简体中文](README.md) | [English](README.en.md) | **日本語**

# WorkBuddy 音声入力

ホットキーを押して話すと、認識した文字が今カーソルのあるウィンドウに自動で貼り付けられます。WorkBuddy の入力欄のために作った小さな音声入力ツールで、Web の音声入力コンポーネントとして単独でも使えます。

リポジトリは 2 つの部分からなります：

| 部分 | 場所 | 役割 |
| --- | --- | --- |
| 音声入力の小窓 | `dictate/` | Windows 用ツール：`Ctrl+Alt+V` で小さなウィンドウが開き、話しながら文字を表示。Enter で元のウィンドウに貼り付け |
| 音声入力コンポーネント | `src/` | フレームワークに依存しない音声入力の中核（`voice-input.js`）+ React 用アダプター（`useVoiceInput.js`）+ フォールバック用の文字起こし API（`asr-server.mjs`） |

> **注意：** 小窓は既定で簡体字中国語（`zh-CN`）を認識し、メッセージも中国語です。コンポーネントの言語は `lang` オプション（例：`ja-JP`、`en-US`）で設定でき、ブラウザの音声認識が対応している範囲で使えます。

## 音声入力の小窓（Windows）

必要なもの：Windows 10/11、Node.js 18 以上、Chrome または Edge。

```powershell
cd dictate
powershell -ExecutionPolicy Bypass -File install.ps1
```

インストールスクリプトは 2 つのことをします：

1. デスクトップに「Voice Input (WorkBuddy)」のショートカットを作り、グローバルホットキー **Ctrl+Alt+V** を割り当てます（ホットキーは Windows のエクスプローラーが担うので、監視用の常駐プログラムは不要です）。
2. 「スタートアップ」フォルダにショートカットを置き、ログオン時にローカルサーバーを非表示で起動します（`serve.vbs`）。初めてホットキーを押したときもすぐにウィンドウが出ます。

使い方：

1. 入力したい場所（例：WorkBuddy の入力欄）にカーソルを置きます。
2. **Ctrl+Alt+V** を押し、小窓が開いたらそのまま話します。認識結果はリアルタイムに表示されます。
3. **Enter** を押すと小窓が閉じ、文字がクリップボードに書き込まれ、元のウィンドウに自動で貼り付けられます（`Ctrl+V` を模擬）。
4. 自動の貼り付けに失敗しても文字はクリップボードに残っており、小窓が手動で貼り付けるよう案内します。

アンインストール：インストールスクリプトの最後に表示される 2 つのショートカットを削除するだけです。

ローカルサーバーは `127.0.0.1:8790` でのみ待ち受け（環境変数 `DICTATE_PORT` で変更可能）、外部には公開しません。

## 音声入力コンポーネント（Web）

`src/voice-input.js` は DOM に触れず、すべての出力をコールバックで渡すので、素のページ、React、Vue のどれにもつなげます：

```js
const vi = VoiceInput.create({
  lang: 'ja-JP',
  asrEndpoint: '/api/asr',
  onPartial: t => showGhost(t),     // リアルタイムの途中結果
  onFinal:   t => appendToInput(t), // 確定した結果
  onError:   e => showBanner(e.title, e.desc, e.recoverable),
});
button.onclick = () => vi.toggle();
```

- **2 つのエンジン**：まずブラウザの Web Speech を使い（話しながら文字が出る）、対応していないブラウザでは自動で MediaRecorder による録音に切り替え、音声全体を `/api/asr` に送って文字起こしします。
- **セッションの分離**：開始のたびに新しいセッション番号を振り、非同期のコールバックはすべてそれを確認するので、「前回の終了イベントが新しい回を止めてしまう」といった競合を防ぎます。
- **完全なエラー処理**：HTTPS が必要、権限の拒否、マイクが見つからない、マイクが使用中、デバイスの切断などに、それぞれタイトル、説明、再試行できるかの印が付いています（メッセージは中国語）。

React での使い方は `src/useVoiceInput.js` の先頭の例を、完全なデモページは `voice-input-demo.html` を参照してください。

### フォールバック用の文字起こし API

```bash
node src/asr-server.mjs                          # 既定は 8787。文字起こしサービス未設定なら 501 を返す
ASR_PROVIDER=mock node src/asr-server.mjs        # デモモード。固定の文字を返すので結合テストに便利
OPENAI_API_KEY=sk-xxx node src/asr-server.mjs    # OpenAI Whisper で文字起こし
ASR_URL=https://your-asr/transcribe node src/asr-server.mjs  # 自前の文字起こしサービスに転送
```

インターフェース：`POST /api/asr`（`multipart/form-data`：`audio=<ファイル>`、`lang=<言語>`）。成功すると `{ text, provider, ms }`、失敗すると `{ error, message }` を返します。音声 1 つあたりの上限は 25 MB です。

## テスト

```bash
node test/unit.cjs     # ユニットテスト：スタブで SpeechRecognition / MediaRecorder / getUserMedia を模擬。ブラウザ不要
node test/e2e.cjs      # ブラウザでのエンドツーエンド（PC の Chrome + 偽のマイク）。先に ASR_PROVIDER=mock で asr-server を起動
node test/widget.cjs   # 小窓のエンドツーエンド（実際の --app= ウィンドウ）。?dry=1 でクリップボードに書くだけでキー操作は模擬しない
```

`e2e.cjs` と `widget.cjs` には `playwright-core` が必要です。スクリプトには作者の PC 上のパスが書かれているので、別の PC で実行する前に自分のインストール場所に書き換えてください。

## ライセンス

[AGPL-3.0](LICENSE)
