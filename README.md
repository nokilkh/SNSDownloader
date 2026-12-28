# SNS Downloader

[繁體中文](#繁體中文) | [English](#english) | [日本語](#日本語)

---

## 繁體中文

**SNS Downloader** 是一款桌面應用程式，能將 **X (Twitter)**、**Instagram** 與 **TikTok** 上可存取的貼文與媒體儲存至自選本機資料夾。所有備份均由使用者手動啟動，介面支援 **繁體中文**、**English** 與 **日本語** 切換，並內建跨平台卡片時間線供離線瀏覽與檢索。

### 主要功能

- **多平台備份（X / Instagram / TikTok）**：支援手動更新單一或全部帳戶，已完整下載的媒體會自動跳過。
- **彈性日期範圍**：可選「全部」、「指定日期之後」或「指定日期範圍」（以香港時間 `UTC+08:00` 計算，起止當日皆包含在內），支援日曆選取或直接輸入 `DD/MM/YYYY`（例如 `26/11/2026`）。
  - 登入 Instagram 後，指定起始日期會讓一般貼文和 Reels 在到達日期邊界時停止翻頁。邊界頁可能含較舊項目。Reels 若缺少發佈日期，程式可按編號推算建立時間，略過可能早於起始日的詳情查詢。這些項目會列為日期未核實，不計入受限，結果仍可能顯示部分完成。
  - X 選擇「全部」時會先儲存時間線，再以已儲存登入按香港曆月向前搜尋（密集月份自動拆分）；若遇平台限流會保留已完成結果，等待 15 分鐘後自動重試，並可隨時停止。
- **單篇貼文補備**：在「貼上連結備份」貼上完整 X、Instagram 或 TikTok 原文連結（或使用「檔案 → 備份已複製的貼文連結」），沿用同一儲存位置與去重規則。
- **安全本機登入**：
  - 在「設定 → 貼上 X 登入資料」輸入兩個欄位，按「驗證並儲存」。驗證失敗會保留原有登入。
  - **Instagram / TikTok**：使用 App 內建獨立登入視窗（Instagram 另支援於檔案選單匯入 Netscape `cookies.txt`）。
  - 永久登入資料只會加密儲存在本機使用者資料目錄。外部工具需要登入時，程式會先核對權限，再在私人暫存目錄建立短暫的明文工作副本。工具關閉後會刪除副本，失敗時會重試並提示。若提示持續，請關閉下載工具、重新啟動應用程式，並在平台撤銷相關登入。
- 在「已下載內容」按平台、帳號、日期、文字或 ALT 搜尋。圖片、影片、純文字及 **IG Stories** 各有獨立分類。只選圖片或影片時不會混入 Stories。點擊卡片可查看媒體、文字與 ALT 的歷史版本。
- **檢視備份結果**：在「備份帳戶」選擇帳戶，即可查看上次備份結果，並開啟或複製失敗或受限的貼文連結。切換帳戶不會啟動備份。
- **清晰本機存檔結構**：每篇貼文獨立存放 `index.md`、`metadata.json` 與媒體原檔：
  ```text
  <備份位置>/X/sample/2024/08/2024-08-27_210800__1234567890/
  ```

- 每批載入 60 篇。搜尋涵蓋全部最新內文及 ALT，開啟詳情時才載入所選版本。「全選目前結果」涵蓋所有符合條件的貼文，包括尚未顯示的項目。確認數量後，每批最多處理 250 篇，逐篇核對後移至系統垃圾桶。已變更或失敗的項目會保留。
- 影片會比較音軌、解像度、幀率與位元率。最高品質無法核實時，會保留可用檔案並顯示限制。
- X 和 TikTok 會核對來源可選格式與實際下載的影片。最高格式已核實時，即使檔案的平均位元率低於來源標稱值，也可確認畫質。舊存檔首次更新可能需要重新下載比對。若只剩已保存影片的畫質未能確認，帳戶列會顯示「畫質待核實」和檔案數，最近成功時間維持不變。

### 如果備份不完整

- 卡片會區分缺檔、媒體損壞、文字或 ALT 未核實，以及畫質升級失敗。無法讀取或格式不支援的記錄會在列表上方列出數量。請檢查儲存位置及權限，再按「重新掃描」。
- 「另存整篇」失敗時，請先補回缺檔再匯出。若顯示結果尚未儲存，請檢查磁碟空間及寫入權限，再按「重試儲存」。重試不會重新下載貼文。
- 「重新檢查」會核對登入和貼文讀取權限，不會中斷進行中的備份或改寫上次結果。若上次更新中斷，請在帳戶列按「更新」重新核對清單及畫質。首次核對可能要重新下載影片。已過期且未加入精選的 Stories 可能無法補回。

### 環境與工具需求

- **Node.js >= 22.12.0**。專案在 CI 使用 Node.js 22。GitHub Actions 本身的執行環境為 Node.js 24。
- 外部下載工具：`gallery-dl`、`yt-dlp`、`ffmpeg`、`ffprobe`
  - **macOS**：執行前可用以下指令確認工具已安裝並位於 `PATH`：
    ```sh
    command -v gallery-dl yt-dlp ffmpeg ffprobe
    ```
    macOS 單篇 TikTok 相冊會使用隨 App 附帶的 `gallery-dl 1.32.21` wheel 並由現有 Python 版 `gallery-dl` 啟動。
  - Windows 開發時請將工具加入 `PATH`。x64 打包以 [工具清單](scripts/windows-tools.json) 固定 `gallery-dl 1.32.22`、`yt-dlp 2026.08.19`、`Deno v2.9.7` 及 FFmpeg／ffprobe `autobuild-2026-11-30-12-45` 的來源與 SHA-256。gallery-dl 仍為 `candidate`，Windows 打包及正式發佈均會被阻擋。

### 快速開始

```sh
npm ci
npm start
```

1. **新增帳戶**：在「備份帳戶」新增平台帳號、設定備份日期範圍，並確認儲存位置。
2. **設定登入**：
   - **X**：在 Chrome 登入 `x.com` → 開啟開發人員工具 → `Application` → `Storage` → `Cookies` → `https://x.com` → 複製 `auth_token` 與 `ct0` 的 Value → 貼入 App「設定 → 貼上 X 登入資料」並按「驗證並儲存」。
   - **Instagram / TikTok**：開啟 App 內建登入視窗登入（Instagram 亦可匯入 Netscape TXT）。
3. **開始備份**：按「更新」或「更新全部帳戶」，或使用「貼上連結備份」單篇補抓。
4. **瀏覽內容**：切至「已下載內容」即可離線搜尋、篩選與檢視貼文及媒體。

### 開發、測試與打包

X 需要 `gallery-dl` 1.32.22 或以上。程式會離線檢查實際回覆路由，無法核實時會標記備份不完整。請先安裝 FFmpeg 和 ffprobe。CI 使用 Python 3.12，請以 `SNS_TEST_PYTHON` 指定已安裝測試套件的 Python。

```sh
python -m pip install yt-dlp==2026.08.19 gallery-dl==1.32.22
npm run test:plugin
npm run check:routes -- --system
npm test                 # 執行單元測試
npm run test:desktop     # 執行桌面端冒煙測試（使用臨時資料與模擬擷取）
npm run check:release    # 檢查發佈設定
npm run build:mac        # 打包 macOS（需於 macOS 執行）
npm run build:win        # 打包 Windows
npm run check:packages
```

**僅限原生 Windows**。`node scripts/prepare-windows-tools.js --verify-only` 會連網下載候選檔，在私人暫存目錄驗證下載摘要、安全解壓、檢查 x64 架構及授權文件，再執行五個工具核對版本與 gallery-dl 路由。結束時會清理暫存，不會建立或改動 `resources/tools/windows/`、修改清單、解除 `candidate` 或建立安裝檔。內檔摘要、二進制再分發授權與 NOTICE 仍須獨立核實。

發佈 `v*` 標籤前，兩個平台須通過測試、桌面驗證、ASAR 及資源檢查。CI 分開核對兩份 SHA-256 清單，僅將六個已驗證安裝檔合併為一份 artifact。發佈工作只可按該 ID 下載。

### 免責聲明與授權

本工具僅供使用者備份自己具備合法存取權限之內容，請遵守各平台服務條款及相關著作權規範。

[MITNC-1.0](LICENSE)（MIT + NO CLAUDE）適用於本專案的原創部分。這是原始碼可見（source-available）的授權，排除 Anthropic 及條款列明的關聯方，其他使用者可按條款商用。由於限制特定對象，此授權不符合 OSI 的開源定義。已按 MIT 發佈的版本沿用原有條款。

內嵌於 gallery-dl 的 Python 探針及 yt-dlp 的 TikTok 擷取插件沿用 MIT 授權。隨附的 gallery-dl 採用 GPL-2.0-only。其他工具及依賴套件各自保留原授權。例外範圍及聲明詳見 [LICENSE](LICENSE)。

---

## English

**SNS Downloader** is a desktop application that archives accessible posts and media from **X (Twitter)**, **Instagram**, and **TikTok** into a local folder of your choice. Backups are triggered manually, the UI supports **Traditional Chinese**, **English**, and **Japanese**, and downloaded posts can be browsed offline in a unified cross-platform card timeline.

### Key Features

- **Multi-Platform Backup (X / Instagram / TikTok)**: Manually update a single account or all accounts at once. Previously downloaded complete media is automatically skipped.
- **Flexible Date Ranges**: Back up everything, posts after a specific date, or a custom date range (calculated in Hong Kong Time `UTC+08:00`, inclusive of both start and end dates). Pick dates via the calendar or enter `DD/MM/YYYY` directly (e.g., `26/11/2026`).
  - When signed in to Instagram, posts and Reels stop paging at the start date. The last page may include older items. If a Reel lacks a publication date, its ID can suggest an earlier creation time. The app skips those detail requests and reports the dates as unverified, separately from limited items. The backup may still show partial completion.
  - For X "All" backups, the app saves the timeline first and then searches backward month-by-month (splitting dense months automatically). On rate limits, partial progress is preserved and retried automatically after 15 minutes; you can stop at any time.
- **Single-Post Backup**: Paste a full X, Instagram, or TikTok post URL under **Back Up by Link** (or use **File → Back up copied post URL**). Uses the same storage folder and deduplication rules.
- **Local-Only Authentication**:
  - For X, enter both values under **Settings → Paste X Login Data** and choose **Verify and Save**. If verification fails, your previous sign-in stays in place.
  - **Instagram / TikTok**: Sign in using the built-in isolated login window (Instagram also supports importing Netscape `cookies.txt` from the File menu).
  - The app encrypts saved sign-in data in its local user data directory. When an external tool needs access, the app checks permissions before creating a short-lived plaintext copy in a private temporary folder. It removes the copy when the tool closes and retries failed cleanup. If the warning persists, close the tools, restart the app and revoke the session on the platform.
- Search **Library** by platform, account, date, post text or ALT. Images, videos, text-only posts and **IG Stories** have separate filters. Selecting only images or videos excludes Stories. Open a card to see media and earlier versions of text and ALT.
- **Backup results** — Select an account in **Accounts** to see its last backup and open or copy links to failed or restricted posts. Selecting an account does not start a backup.
- **Clean Local Archive Structure**: Each post is stored in its own directory with `index.md`, `metadata.json`, and original media files:
  ```text
  <backup-dir>/X/sample/2024/08/2024-08-27_210800__1234567890/
  ```

- The library loads 60 cards at a time. Search covers full current text and ALT across all pages. Open a post to load a particular version. **Select All Matching Posts** includes unseen results. After you confirm the count, the app checks each folder and moves it to Trash in batches of up to 250. Changed or failed items stay in place.
- Video checks compare audio, resolution, frame rate and bitrate. The app keeps usable files and reports any uncertainty about the highest quality.
- For X and TikTok, the app checks the downloaded video against the available formats. A verified top format can have a lower average bitrate than advertised. The first update of an older archive may download the video again for comparison. If only video quality remains uncertain, the account shows “Quality unverified” and the number of saved files. The last successful backup time stays unchanged.

### If a backup is incomplete

- Cards distinguish missing or damaged files, unverified text or ALT, and failed quality upgrades. The library counts unreadable records and unsupported formats above the results. Check the storage location and permissions, then choose **Rescan**.
- If **Save Post** fails, recover missing files before exporting again. If results are unsaved, check free space and write permissions, then choose **Retry Save**. This retries the write without downloading posts again.
- **Recheck** verifies sign-in and access to posts without interrupting a backup or replacing the previous report. After an interruption, choose **Update** on the account to check the listing and video quality again. The first check may download videos again. Expired Stories may be unavailable unless saved to Highlights.

### Requirements

- **Node.js >= 22.12.0**. CI runs the project on Node.js 22. The GitHub Actions themselves run on Node.js 24.
- External media tools: `gallery-dl`, `yt-dlp`, `ffmpeg`, `ffprobe`
  - **macOS**: Verify tool availability on your `PATH`:
    ```sh
    command -v gallery-dl yt-dlp ffmpeg ffprobe
    ```
    Single-post TikTok photo albums on macOS use the bundled `gallery-dl 1.32.21` wheel launched via your existing Python `gallery-dl`.
  - For Windows development, put the tools on `PATH`. The x64 [tool manifest](scripts/windows-tools.json) pins sources and SHA-256 digests for `gallery-dl 1.32.22`, `yt-dlp 2026.08.19`, `Deno v2.9.7` and FFmpeg/ffprobe `autobuild-2026-11-30-12-45`. The gallery-dl entry remains a `candidate`, blocking Windows packaging and release.

### Quick Start

```sh
npm ci
npm start
```

1. **Add an Account**: Open **Accounts**, add an X / Instagram / TikTok handle, choose a date range, and confirm the storage location.
2. **Sign In**:
   - **X**: Sign in to `x.com` in Chrome → open DevTools → `Application` → `Storage` → `Cookies` → `https://x.com` → copy the `Value` of `auth_token` and `ct0` → paste them in **Settings → Paste X Login Data** and click **Verify and Save**.
   - **Instagram / TikTok**: Use the built-in login window (or import Netscape TXT for Instagram).
3. **Run Backup**: Click **Update** or **Update All**, or back up individual posts by pasting a URL.
4. **Browse Offline**: Switch to **Library** to search, filter, and view archived posts and media.

### Development, Testing & Building

X requires `gallery-dl` 1.32.22 or later. An offline check verifies the reply route. Unverified coverage is reported as incomplete. Install FFmpeg and ffprobe first. CI uses Python 3.12. Set `SNS_TEST_PYTHON` to the interpreter with the test dependencies.

```sh
python -m pip install yt-dlp==2026.08.19 gallery-dl==1.32.22
npm run test:plugin
npm run check:routes -- --system
npm test                 # Run unit tests
npm run test:desktop     # Run desktop smoke tests (uses temp data & mocked fetch)
npm run check:release    # Verify release configuration
npm run build:mac        # Build macOS package (run on macOS)
npm run build:win        # Build Windows package
npm run check:packages
```

**Native Windows only.** `node scripts/prepare-windows-tools.js --verify-only` downloads candidates over the network into private staging. It verifies download hashes, extracts selected ZIP members, checks x64 binaries and license files, then runs all five tools to verify versions and gallery-dl routes. It cleans up staging and leaves `resources/tools/windows/` and the manifest untouched. It cannot promote a `candidate` or create installers. Inner file hashes, binary redistribution terms and NOTICE requirements still need independent review.

Both platforms must pass tests, desktop smoke, ASAR and resource checks before a `v*` release. CI checks each platform’s SHA-256 list separately, then combines only the six verified installers into one artifact. Release downloads it by ID.

### Disclaimer & License

Use this tool only for content you have lawful permission to access, and respect each platform's terms of service and applicable copyright laws.

[MITNC-1.0](LICENSE) (MIT + NO CLAUDE) covers this project's original work. This source-available license excludes Anthropic and the related parties it defines. Other users may use the work commercially under its terms. The exclusion falls outside the OSI definition of open source. Earlier MIT versions retain their original terms.

The Python probe loaded by gallery-dl and the TikTok extractor plugin for yt-dlp remain under MIT. The bundled gallery-dl wheel is licensed under GPL-2.0-only. Other tools and dependencies retain their own licenses. See [LICENSE](LICENSE) for the exact scope and notices.

---

## 日本語

**SNS Downloader** は、**X (Twitter)**、**Instagram**、**TikTok** で取得可能な投稿やメディアを、指定したローカルフォルダーに保存できるデスクトップアプリです。バックアップは手動で実行でき、UI は **繁體中文**・**English**・**日本語** の切り替えに対応しています。保存した投稿は、プラットフォーム横断のカード型タイムラインでオフライン閲覧・検索できます。

### 主な機能

- **マルチプラットフォーム対応（X / Instagram / TikTok）**：個別アカウントまたは全アカウントを手動で更新できます。すでに完全取得済みのメディアは自動でスキップします。
- **柔軟な期間指定**：「すべて」「指定日以降」「期間指定」から選択できます（香港時間 `UTC+08:00` 基準、開始日・終了日とも含む）。カレンダー選択のほか、`DD/MM/YYYY`（例：`26/11/2026`）の直接入力にも対応しています。
  - Instagram にログインして開始日を指定すると、通常投稿とリールは開始日に達したページで取得を停止します。そのページには古い投稿が含まれる場合があります。公開日が不明で ID から開始日前の作成と推定されるリールは、詳細の取得を省略します。日付未確認の件数は制限件数と分けて表示し、結果は一部完了になる場合があります。
  - X で「すべて」を選んだ場合、まずタイムラインを保存し、その後保存済みログインを使って香港暦の月単位で遡って検索します（投稿が多い月は自動分割）。レート制限時は取得済み分を保持したまま 15 分待機して自動再試行し、いつでも停止できます。
- **単一投稿の補完バックアップ**：「投稿リンクからバックアップ」に X / Instagram / TikTok の投稿 URL を貼り付ける（または「ファイル → コピー済み投稿 URL をバックアップ」）ことで、同じ保存先・重複排除ルールで単体保存できます。
- **安全なローカルログイン**：
  - X は「設定 → X のログイン情報を貼り付ける」で両方の値を入力し、「確認して保存」を押します。確認に失敗した場合、既存のログイン情報は保持されます。
  - **Instagram / TikTok**：アプリ内蔵の独立ログインウィンドウを使用します（Instagram はファイルメニューから Netscape `cookies.txt` のインポートにも対応）。
  - 保存するログイン情報は端末のユーザーデータ領域で暗号化します。外部ツールが必要とする場合に限り、アクセス権を確認した専用の一時フォルダーに平文の作業用コピーを作成します。ツール終了後に削除し、失敗した場合は再試行します。警告が続く場合はツールを終了し、アプリを再起動して各サービスで該当のセッションを終了してください。
- 「ライブラリ」でサービス、アカウント、日付、本文、ALT を検索できます。画像・動画・テキストのみ・**IG ストーリーズ** は別々に絞り込めます。画像や動画だけを選んだ場合、ストーリーズは含まれません。カードを開くと、メディアや本文・ALT の変更履歴を確認できます。
- **バックアップ結果**　「バックアップ対象」でアカウントを選ぶと、前回の結果を確認し、取得に失敗した投稿や制限のある投稿のリンクを開いたりコピーしたりできます。選択するだけでバックアップが始まることはありません。
- **分かりやすい保存構造**：投稿ごとにフォルダーを作成し、`index.md`、`metadata.json`、メディア原本を保存します。
  ```text
  <保存先>/X/sample/2024/08/2024-08-27_210800__1234567890/
  ```

- 一覧は 60 件ずつ読み込みます。検索対象は全投稿の最新の本文と ALT です。詳細を開くと選んだ版を読み込みます。「絞り込み結果をすべて選択」には未表示の投稿も含まれます。件数の確認後、最大 250 件ずつ処理し、各フォルダーを再確認してからゴミ箱に移します。変更された投稿や移動に失敗した投稿は残ります。
- 動画の音声、解像度、フレームレート、ビットレートを比較します。最高画質を確認できない場合は取得できたファイルを保持し、その旨を表示します。
- X と TikTok では配信形式とダウンロードした動画を照合します。最高画質の形式であることを確認できれば、平均ビットレートが公称値を下回っていても画質を確認済みとします。以前の保存分は初回更新時に照合のため再ダウンロードする場合があります。保存済み動画の画質だけが未確認の場合は、アカウント欄に「画質未確認」と件数を表示し、前回の成功日時を維持します。

### バックアップが不完全な場合

- カードにはファイルの不足や破損、本文や ALT の確認状況、高画質版の取得失敗が表示されます。読み取れない記録や未対応の形式は一覧の上に件数が表示されます。保存先と権限を確認し、「再読み込み」を押してください。
- 「投稿を保存」に失敗した場合は、不足ファイルを補ってから再度保存してください。結果が未保存の場合は、空き容量と書き込み権限を確認して「保存を再試行」を押してください。投稿の再取得は行いません。
- 「再確認」でログイン状態と投稿へのアクセスを確認できます。実行中のバックアップや前回の結果には影響しません。前回の処理が中断した場合は、アカウントの「更新」で投稿一覧と画質を再確認してください。初回の確認時に動画を再ダウンロードする場合があります。ハイライトに残っていない期限切れのストーリーズは取得できない場合があります。

### 動作要件

- **Node.js >= 22.12.0**。CI ではプロジェクトに Node.js 22 を使用します。GitHub Actions 自体は Node.js 24 で動作します。
- 外部ダウンロードツール：`gallery-dl`、`yt-dlp`、`ffmpeg`、`ffprobe`
  - **macOS**：起動前に `PATH` 上で利用可能か確認してください：
    ```sh
    command -v gallery-dl yt-dlp ffmpeg ffprobe
    ```
    macOS での単一 TikTok フォト投稿は、アプリ同梱の `gallery-dl 1.32.21` wheel を既存の Python 版 `gallery-dl` から起動して処理します。
  - Windows の開発環境では各ツールを `PATH` に追加してください。x64 用の[ツール一覧](scripts/windows-tools.json)で `gallery-dl 1.32.22`、`yt-dlp 2026.08.19`、`Deno v2.9.7`、FFmpeg／ffprobe `autobuild-2026-11-30-12-45` の配布元と SHA-256 を固定しています。gallery-dl は `candidate` のため、Windows のパッケージ作成と正式リリースを停止しています。

### クイックスタート

```sh
npm ci
npm start
```

1. **アカウントを追加**：「バックアップ対象」で対象アカウントを追加し、バックアップ期間と保存先を確認します。
2. **ログイン設定**：
   - **X**：Chrome で `x.com` にログイン → デベロッパーツール → `Application` → `Storage` → `Cookies` → `https://x.com` → `auth_token` と `ct0` の Value をコピー → アプリの「設定 → X のログイン情報を貼り付ける」に貼り付けて「確認して保存」を押します。
   - **Instagram / TikTok**：内蔵ログインウィンドウからログインします（Instagram は Netscape TXT インポートも可）。
3. **バックアップ実行**：「更新」または「すべて更新」を押すか、URL を貼り付けて単一投稿を保存します。
4. **オフライン閲覧**：「ライブラリ」タブで投稿やメディアを検索・フィルタリングして閲覧できます。

### 開発・テスト・ビルド

X には `gallery-dl` 1.32.22 以降が必要です。返信取得の経路をオフラインで検証し、確認できない場合はバックアップを未完了と表示します。事前に FFmpeg と ffprobe をインストールしてください。CI では Python 3.12 を使用します。テスト用パッケージをインストールした Python を `SNS_TEST_PYTHON` に指定してください。

```sh
python -m pip install yt-dlp==2026.08.19 gallery-dl==1.32.22
npm run test:plugin
npm run check:routes -- --system
npm test                 # ユニットテストを実行
npm run test:desktop     # デスクトップのスモークテストを実行（一時データ・モック取得を使用）
npm run check:release    # リリース設定を確認
npm run build:mac        # macOS パッケージをビルド（macOS 上で実行）
npm run build:win        # Windows パッケージをビルド
npm run check:packages
```

**Windows 実機専用**。`node scripts/prepare-windows-tools.js --verify-only` はネットワーク経由で候補ファイルを専用の一時フォルダーにダウンロードします。ハッシュを照合して必要な ZIP 項目を展開し、x64 形式とライセンス文書を確認してから、5 つのツールを実行してバージョンと gallery-dl の取得経路を検証します。終了時に一時ファイルを削除します。`resources/tools/windows/` の作成・変更、マニフェストの変更、`candidate` の解除、インストーラーの作成は行いません。展開後のハッシュ、バイナリの再配布条件と NOTICE は別途確認が必要です。

`v*` タグでの公開には両 OS のテスト、デスクトップ動作確認、ASAR とリソースの検証が必要です。CI は OS ごとに SHA-256 一覧を照合し、検証済みのインストーラー 6 点だけを 1 つのアーティファクトにまとめます。公開ジョブはその ID を指定して取得します。

### 免責事項・ライセンス

本ツールは正規のアクセス権限を持つコンテンツのバックアップのみを目的としています。各プラットフォームの利用規約および著作権法を遵守してご利用ください。

本プロジェクトの独自部分には [MITNC-1.0](LICENSE)（MIT + NO CLAUDE）を適用します。ソースコードを公開するこのライセンスは、Anthropic と条項に定める関係者を対象から除外します。それ以外の方は条件に従って商用利用できます。この除外規定のため、OSI のオープンソースの定義には該当しません。過去に MIT ライセンスで公開した版には従来の条件が適用されます。

gallery-dl が読み込む Python の検査コードと yt-dlp 用の TikTok 抽出プラグインには引き続き MIT ライセンスが適用されます。同梱の gallery-dl は GPL-2.0-only です。その他のツールや依存パッケージにはそれぞれのライセンスが適用されます。適用範囲と表記は [LICENSE](LICENSE) をご覧ください。
