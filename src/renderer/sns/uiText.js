(function(factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else window.snsText=factory();
})(function(){
function formatCooldownCountdown(until,now=Date.now()){
  const targetTime=Date.parse(until);
  if(!Number.isFinite(targetTime))return null;
  const totalSeconds=Math.max(0,Math.ceil((targetTime-now)/1000));
  return String(Math.floor(totalSeconds/60)).padStart(2,'0')+':'+String(totalSeconds%60).padStart(2,'0');
}
const translations={
  en:{
    '主選單':'Main navigation','備份帳戶':'Accounts','已下載內容':'Library','設定':'Settings','新增備份帳戶':'Add Account',
    '更新全部帳戶':'Update All','儲存位置':'Storage Location','更改位置':'Change Folder','暫停':'Pause','停止':'Stop',
    '全部':'All','重新掃描':'Rescan','選擇瀏覽來源':'Choose Folder','搜尋貼文文字或 ALT':'Search post text or ALT',
    '開啟日曆':'Open calendar','請以 DD/MM/YYYY 格式輸入有效日期。':'Enter a valid date in DD/MM/YYYY format.',
    '開始日期':'Start Date','結束日期':'End Date','圖片':'Images','影片':'Videos','只顯示有 ALT':'With ALT only',
    'IG Stories':'IG Stories','Story':'Story',
    '全部平台':'All Platforms','全部帳號':'All Accounts','帳號':'Account','分類':'Type','純文字':'Text Only',
    '排序':'Sort','最新到最舊':'Newest first','最舊到最新':'Oldest first','香港時間 UTC+08:00':'Hong Kong Time UTC+08:00',
    '返回貼文列表':'Back to Posts','顯示更多貼文':'Show More Posts','無日期':'No date','無貼文文字':'No post text',
    '尚無已下載貼文。':'No downloaded posts yet.','找不到符合條件的貼文。請嘗試更改篩選條件。':'No posts match your filters. Try adjusting your criteria.',
    '清除篩選':'Clear Filters','平台登入身份':'Platform Logins','備份儲存位置':'Backup Storage Location',
    '平台':'Platform','帳號 ID 或個人頁連結':'Account handle or profile URL','備份範圍':'Backup Scope',
    '全部可取得內容':'All available content','指定日期之後':'From a specific date','儲存帳戶':'Save Account','取消':'Cancel',
    '指定日期範圍':'Specific date range','按香港時間計算，開始與結束日期皆包含當日。':'Based on Hong Kong Time; both start and end dates are inclusive.',
    '結束日期須等於或晚於開始日期。':'End date must be on or after the start date.',
    '移出備份清單？':'Remove from backup list?','移出清單，保留檔案':'Remove from list, keep files',
    '選擇一個帳戶更新，或手動更新全部；完整媒體會跳過。':'Choose an account to update, or update all manually; complete media will be skipped.',
    '預設先嘗試免登入。需要時可在網站視窗登入，每個平台可使用一個登入身份備份多個帳戶。':'Public access is tried first by default. Sign in via the site window when needed; one login per platform can back up multiple accounts.',
    '更換位置只影響新下載，舊檔案保留在原位。':'Changing the location only affects new downloads; existing files stay where they are.',
    '包含所選當日，香港時間 00:00 起。':'Includes the selected day starting at 00:00 Hong Kong Time.',
    '已下載內容、舊版本與登入資料將會保留。':'Downloaded content, previous versions, and login data will be kept.',
    '更新':'Update','範圍設定':'Scope Settings','查看結果':'View Results',
    '移出清單':'Remove','未開始':'Not Started','進行中':'In Progress','部分完成':'Partially Complete','本次完成':'Complete','未能備份':'Backup Failed','已停止':'Stopped',
    '最近嘗試':'Last attempt','最近成功':'Last success','新增貼文（篇）':'New posts','跳過媒體（檔）':'Skipped media',
    '文字／ALT 更新（篇）':'Text / ALT updated','畫質升級（檔）':'Quality upgraded','失敗項目（個）':'Failed','受限項目（個）':'Limited',
    '貼上連結備份':'Back Up by Link','X、Instagram 或 TikTok 原文連結':'X, Instagram, or TikTok post link',
    '備份此篇貼文':'Back Up Post','存入目前的備份位置，已保存的完整媒體會跳過。':'Saved to the current backup location; already saved complete media will be skipped.',
    '正在讀取貼文':'Reading post','請貼上有效的 X、Instagram 或 TikTok 貼文連結。':'Paste a valid X, Instagram, or TikTok post link.',
    '請等待目前的備份完成後，再試一次。':'Wait for the current backup to finish, then try again.',
    '失敗與受限的貼文':'Failed and limited posts','開啟原文':'Open Original','複製連結':'Copy Link',
    '已複製連結':'Link copied','未取得原文連結':'Original link unavailable',
    '未能讀取的清單項目，未取得原文連結。':'Items that could not be read from the listing do not have an original link.',
    '本次結果沒有原文連結記錄。':'No original links were recorded for this run.',
    '開啟登入視窗':'Open Sign-In Window','重新檢查':'Recheck','清除登入資料':'Clear Login','繼續更新':'Resume',
    '貼上 X 登入資料':'Paste X Login Data',
    '在 Chrome 登入 x.com，開啟開發人員工具 → Application → Storage → Cookies → https://x.com。按 Name 尋找 auth_token 與 ct0，分別複製 Value，貼入下方同名欄位，再按「驗證並儲存」。':'Sign in to x.com in Chrome, open DevTools → Application → Storage → Cookies → https://x.com. Find auth_token and ct0 by Name, copy each Value into the matching field below, then click "Verify and Save".',
    '驗證並儲存':'Verify and Save',
    '登入資料通過驗證後才會儲存。驗證失敗時，原有登入資料會保留。':'Login data will be saved after verification. Existing login data will be kept if verification fails.',
    '請分別貼上 auth_token 與 ct0 的完整 Value。':'Paste the complete Value for both auth_token and ct0.',
    '請等待目前的備份完成後，再儲存登入資料。':'Wait for the current backup to finish before saving login data.',
    '未能儲存登入資料。':'Could not save login data.',
    '最新版本':'Latest version','舊版本':'Previous version','貼文文字':'Post Text','原文連結':'Original Post','開啟資料夾':'Open Folder',
    '另存整篇':'Save Post','另存原檔':'Save Original File','複製 ALT':'Copy ALT',
    '尚未有備份帳戶。請按「新增備份帳戶」開始。':'No backup accounts yet. Click "Add Account" to get started.',
    '正在掃描備份資料夾…':'Scanning backup folder…','媒體缺失或未下載':'Media missing or not downloaded',
    '最高畫質未能確認':'Highest quality unverified',
    '正在停止':'Stopping','等待目前檔案完成':'Waiting for current file to finish','已暫停':'Paused','正在核對帳戶清單':'Checking account listing',
    '正在保存貼文與媒體':'Saving posts and media','正在檢查儲存位置':'Checking storage location',
    '查看舊版本':'View previous versions','按「更新」後才會開始備份。':'Backup will start once you click Update.',
    '未登入，可先嘗試公開內容':'Not signed in; public content can be tried first','等待您完成網站登入':'Waiting for you to finish signing in on the site',
    '登入資料已取得，待驗證':'Login data captured, pending verification','正在驗證下載存取':'Verifying download access',
    '下載存取已驗證':'Download access verified','登入存取未能驗證，請重新登入或檢查。':'Could not verify login access. Sign in again or recheck.',
    '系統加密暫時不可用':'System encryption is currently unavailable','已完成操作。':'Done.',
    '儲存位置不可用，請重新連接或更改位置。':'Storage location is unavailable. Reconnect it or choose another folder.',
    '請選擇備份資料夾以外的位置。':'Choose a location outside the backup folder.',
    '請輸入有效的帳號或個人頁連結。':'Enter a valid account handle or profile URL.',
    '請選擇有效日期。':'Select a valid date.',
    '操作未能完成，請檢查設定後再試。':'The operation could not be completed. Check your settings and try again.',
    '選取貼文':'Select Posts','清除選取':'Clear Selection','刪除已選取':'Delete Selected',
    '取消選取':'Cancel Selection','刪除貼文':'Delete Post','移至垃圾桶':'Move to Trash',
    '將此篇貼文移至垃圾桶？':'Move this post to Trash?',
    '貼文資料夾與其中的媒體檔案將會移至系統垃圾桶，可於系統垃圾桶還原。':'The post folder and its media files will be moved to the system Trash and can be restored from there.',
    '若貼文仍在帳戶備份範圍內，下次更新可能會重新下載。':'If the post is still within the account backup scope, it may be downloaded again on the next update.',
    '未能將貼文移至垃圾桶，請檢查儲存位置權限或磁碟狀態。':'Could not move posts to Trash. Check storage permissions or drive status.',
    '貼文資料夾已不存在，已從列表移除。':'The post folder no longer exists and has been removed from the list.'
  },
  ja:{
    '主選單':'メインメニュー','備份帳戶':'バックアップ対象','已下載內容':'ライブラリ','設定':'設定','新增備份帳戶':'アカウントを追加',
    '更新全部帳戶':'すべて更新','儲存位置':'保存先','更改位置':'保存先を変更','暫停':'一時停止','停止':'停止',
    '全部':'すべて','重新掃描':'再読み込み','選擇瀏覽來源':'フォルダーを選択','搜尋貼文文字或 ALT':'本文・ALT を検索',
    '開啟日曆':'カレンダーを開く','請以 DD/MM/YYYY 格式輸入有效日期。':'有効な日付を DD/MM/YYYY 形式で入力してください。',
    '開始日期':'開始日','結束日期':'終了日','圖片':'画像','影片':'動画','只顯示有 ALT':'ALT 付きのみ',
    'IG Stories':'IG ストーリーズ','Story':'ストーリーズ',
    '全部平台':'すべてのサービス','全部帳號':'すべてのアカウント','帳號':'アカウント','分類':'種類','純文字':'テキストのみ',
    '排序':'並び順','最新到最舊':'新しい順','最舊到最新':'古い順','香港時間 UTC+08:00':'香港時間 UTC+08:00',
    '返回貼文列表':'投稿一覧に戻る','顯示更多貼文':'さらに表示','無日期':'日付不明','無貼文文字':'本文なし',
    '尚無已下載貼文。':'保存済みの投稿はありません。','找不到符合條件的貼文。請嘗試更改篩選條件。':'一致する投稿がありません。絞り込み条件を変更してください。',
    '清除篩選':'絞り込みを解除','平台登入身份':'サービスのログイン','備份儲存位置':'バックアップの保存先',
    '平台':'サービス','帳號 ID 或個人頁連結':'アカウント名またはプロフィール URL','備份範圍':'取得範囲',
    '全部可取得內容':'取得可能な全件','指定日期之後':'指定日以降','儲存帳戶':'保存','取消':'キャンセル',
    '指定日期範圍':'期間を指定','按香港時間計算，開始與結束日期皆包含當日。':'香港時間で、開始日と終了日を含みます。',
    '結束日期須等於或晚於開始日期。':'終了日は開始日以降の日付を選んでください。',
    '移出備份清單？':'一覧から削除しますか？','移出清單，保留檔案':'ファイルを残して一覧から削除',
    '選擇一個帳戶更新，或手動更新全部；完整媒體會跳過。':'個別または一括で更新できます。保存済みのファイルはスキップします。',
    '預設先嘗試免登入。需要時可在網站視窗登入，每個平台可使用一個登入身份備份多個帳戶。':'まずログインせずに試します。必要な場合は専用のサイト画面でログインしてください。',
    '更換位置只影響新下載，舊檔案保留在原位。':'変更は新しいダウンロードに適用されます。既存のファイルは移動しません。',
    '包含所選當日，香港時間 00:00 起。':'指定日の午前0時（香港時間）から含みます。',
    '已下載內容、舊版本與登入資料將會保留。':'保存した内容、過去の版、ログイン情報は保持されます。',
    '更新':'更新','範圍設定':'範囲を設定','查看結果':'結果を表示',
    '移出清單':'一覧から外す','未開始':'未実行','進行中':'実行中','部分完成':'一部完了','本次完成':'今回の更新完了','未能備份':'バックアップ失敗','已停止':'停止済み',
    '最近嘗試':'最終実行','最近成功':'最終成功','新增貼文（篇）':'新規投稿','跳過媒體（檔）':'スキップしたファイル',
    '文字／ALT 更新（篇）':'本文・ALT の更新','畫質升級（檔）':'画質向上','失敗項目（個）':'失敗','受限項目（個）':'制限あり',
    '貼上連結備份':'投稿リンクからバックアップ','X、Instagram 或 TikTok 原文連結':'X、Instagram、TikTok の投稿リンク',
    '備份此篇貼文':'この投稿を保存','存入目前的備份位置，已保存的完整媒體會跳過。':'現在の保存先に保存します。保存済みの完全なファイルはスキップします。',
    '正在讀取貼文':'投稿を取得中','請貼上有效的 X、Instagram 或 TikTok 貼文連結。':'有効な X、Instagram、TikTok の投稿リンクを貼り付けてください。',
    '請等待目前的備份完成後，再試一次。':'処理中のバックアップが終わってからお試しください。',
    '失敗與受限的貼文':'失敗または制限のあった投稿','開啟原文':'元の投稿を開く','複製連結':'リンクをコピー',
    '已複製連結':'リンクをコピーしました','未取得原文連結':'投稿リンクを取得できませんでした',
    '未能讀取的清單項目，未取得原文連結。':'一覧から取得できなかった項目には、投稿リンクがありません。',
    '本次結果沒有原文連結記錄。':'この実行結果には投稿リンクの記録がありません。',
    '開啟登入視窗':'ログイン画面を開く','重新檢查':'再確認','清除登入資料':'ログイン情報を消去','繼續更新':'再開',
    '貼上 X 登入資料':'X のログイン情報を貼り付ける',
    '在 Chrome 登入 x.com，開啟開發人員工具 → Application → Storage → Cookies → https://x.com。按 Name 尋找 auth_token 與 ct0，分別複製 Value，貼入下方同名欄位，再按「驗證並儲存」。':'Chrome で x.com にログインし、開発者ツール → Application → Storage → Cookies → https://x.com を開きます。auth_token と ct0 の Value を同名の欄に貼り付け、「確認して保存」をクリックしてください。',
    '驗證並儲存':'確認して保存',
    '登入資料通過驗證後才會儲存。驗證失敗時，原有登入資料會保留。':'確認に成功した場合のみログイン情報を保存します。失敗した場合は既存のログイン情報を保持します。',
    '請分別貼上 auth_token 與 ct0 的完整 Value。':'auth_token と ct0 の値をそれぞれ完全に貼り付けてください。',
    '請等待目前的備份完成後，再儲存登入資料。':'バックアップの終了後にログイン情報を保存してください。',
    '未能儲存登入資料。':'ログイン情報を保存できませんでした。',
    '最新版本':'最新版','舊版本':'過去の版','貼文文字':'本文','原文連結':'元の投稿','開啟資料夾':'フォルダーを開く',
    '另存整篇':'投稿を保存','另存原檔':'元のファイルを保存','複製 ALT':'ALT をコピー',
    '尚未有備份帳戶。請按「新增備份帳戶」開始。':'バックアップ対象がありません。アカウントを追加してください。',
    '正在掃描備份資料夾…':'バックアップを読み込み中…','媒體缺失或未下載':'ファイルが未保存または見つかりません',
    '最高畫質未能確認':'最高画質を確認できません',
    '正在停止':'停止中','等待目前檔案完成':'処理中のファイルを待機中','已暫停':'一時停止中','正在核對帳戶清單':'投稿一覧を確認中',
    '正在保存貼文與媒體':'投稿とメディアを保存中','正在檢查儲存位置':'保存先を確認中',
    '查看舊版本':'過去の版を表示','按「更新」後才會開始備份。':'更新ボタンを押すとバックアップが始まります。',
    '未登入，可先嘗試公開內容':'未ログイン。公開内容を取得できます','等待您完成網站登入':'サイトでログインしてください',
    '登入資料已取得，待驗證':'ログイン情報を取得しました。確認待ちです','正在驗證下載存取':'ダウンロードのアクセスを確認中',
    '下載存取已驗證':'アクセスを確認済み','登入存取未能驗證，請重新登入或檢查。':'アクセスを確認できません。再ログインまたは再確認してください。',
    '系統加密暫時不可用':'システム暗号化を利用できません','已完成操作。':'操作が完了しました。',
    '儲存位置不可用，請重新連接或更改位置。':'保存先を利用できません。接続または設定を確認してください。',
    '請選擇備份資料夾以外的位置。':'バックアップフォルダー以外の保存先を選んでください。',
    '請輸入有效的帳號或個人頁連結。':'有効なアカウント名またはプロフィール URL を入力してください。',
    '請選擇有效日期。':'有効な日付を選んでください。',
    '操作未能完成，請檢查設定後再試。':'操作を完了できませんでした。設定を確認して再試行してください。',
    '選取貼文':'投稿を選択','清除選取':'選択を解除','刪除已選取':'選択を削除',
    '取消選取':'選択を終了','刪除貼文':'投稿を削除','移至垃圾桶':'ゴミ箱に移動',
    '將此篇貼文移至垃圾桶？':'この投稿をゴミ箱に移動しますか？',
    '貼文資料夾與其中的媒體檔案將會移至系統垃圾桶，可於系統垃圾桶還原。':'投稿フォルダーとメディアファイルはシステムのゴミ箱に移動され、ゴミ箱から復元できます。',
    '若貼文仍在帳戶備份範圍內，下次更新可能會重新下載。':'アカウントの取得範囲内にある投稿は、次回の更新で再取得される場合があります。',
    '未能將貼文移至垃圾桶，請檢查儲存位置權限或磁碟狀態。':'投稿をゴミ箱に移動できませんでした。保存先の権限やドライブ状態をご確認ください。',
    '貼文資料夾已不存在，已從列表移除。':'投稿フォルダーは既に存在しないため、一覧から除外しました。'
  }
};
const libraryTypes={image:'圖片',video:'影片',text:'純文字',story:'IG Stories'};
const labels={
  'retryMissing':'只補缺漏',
  'retryMissingHint':'只重試已知未完成項目，不會下載新貼文。',
  'no-retry-items':'目前沒有需要補下載的項目。',
  'retrying':'正在補下載未完成項目',
  'deleting':'正在將貼文移至垃圾桶',
  'busy-deleting':'請等待刪除操作完成後再試。',
  'archive-changed':'貼文資料夾已變更，請重新整理列表後再試。',
  'stopping-operation':'正在停止工作及整理暫存檔案',
  'media-invalid':'媒體檔案不完整，請重新下載。',
  'media-unverified':'未能確認媒體檔案是否完整。',
  'quality-upgrade-failed':'未能取得更高畫質，已保留原有檔案。',
  'archive-inconsistent':'存檔資料尚未同步，請重新執行更新。',
  'archive-conflict':'存檔位置有同名或身份不符的資料夾，已保留原有內容。',
  'content-unverified':'部分貼文內容未能核對，已保留原有文字。',
  'listing-incomplete':'清單未能完整核對，已取得的內容會保留。',
  'post-incomplete':'此篇貼文仍有未能取得或核對的內容。',
  'history-pending':'部分日期仍有未完成項目，下次更新會繼續核對。',
  'listing-order-unverified':'平台未能提供可確認的完整日期範圍。',
  'media-rate-limit':'平台暫時限制媒體下載，已完成的檔案會保留。',
  'range-changed':'備份範圍已更改，請按「更新」核對新範圍。',
  access:'部分內容需要登入才能讀取。',network:'無法連接平台，請檢查網絡後再試。','rate-limit':'平台暫時限制請求，請稍後再試。',
  storage:'儲存位置不可用，請重新連接或更改位置。',extractor:'未能取得內容。請稍後再試或檢查下載工具。',
  forbidden:'平台拒絕讀取（HTTP 403）。',
  'profile-unverified':'平台未能提供此帳戶的清單。請核對帳號及登入狀態。',
  'ig-web-unverified':'Instagram Web 未能提供可核對的貼文清單。',
  'ig-web-bootstrap':'Instagram 首頁缺少讀取清單所需的登入資料。',
  'ig-web-query':'Instagram 已回應，但貼文清單格式未能核對。',
  'ig-web-identity':'Instagram 貼文清單未能核對目標帳戶身份。',
  'replies-unverified':'已嘗試讀取公開貼文，回覆清單仍未能核對。',
  'photos-unverified':'未能核對完整相片清單。已成功備份的相片與影片將會保留。',
  'tiktok-empty-body':'TikTok 帳戶清單回應無內容，相片清單未能核對。',
  'missing-tool':'找不到下載工具。請安裝 gallery-dl、yt-dlp、ffmpeg 與 ffprobe。',
  'outdated-tool':'gallery-dl 版本過舊，請更新至 1.32.22 或以上版本後再試。',
  identity:'來源帳戶身份有變更，請確認帳號。','unknown-date':'部分內容日期不明，未能套用日期範圍。',
  unavailable:'未能重新取得部分項目。',unverified:'平台返回的內容未能核對。',
  'unverified-empty':'清單未能確認。暫時未取得貼文。',
  'x-date-unverified':'X 未能核對所選日期的貼文清單。',
  'reels-unverified':'Reels 清單未能核對。一般貼文清單不受影響。',
  'stories-unverified':'本次未能核對 Stories。已過期且未加入精選的內容無法補回。',
  'highlights-unverified':'精選清單未能核對。一般貼文清單不受影響。',
  'ig-scopes-pending':'一般貼文清單已讀取完成。再次按「更新」才會以新方式讀取 Reels、Stories 與精選。'
};
const pageTitles={accounts:'備份帳戶',library:'已下載內容',settings:'設定'};
const phases={running:'進行中',partial:'部分完成',complete:'本次完成',failed:'未能備份',stopped:'已停止'};
const metrics=[
  ['added','新增貼文（篇）'],['skipped','跳過媒體（檔）'],['versions','文字／ALT 更新（篇）'],
  ['upgraded','畫質升級（檔）'],['failed','失敗項目（個）'],['limited','受限項目（個）']
];
const loginCopy={
  anonymous:'未登入，可先嘗試公開內容', waiting:'等待您完成網站登入',
  saved:'登入資料已取得，待驗證', checking:'正在驗證下載存取', connected:'下載存取已驗證',
  'no-encryption':'系統加密暫時不可用',
  'public-access':'公開貼文可以讀取，登入狀態尚未確認。',
  'authenticated-access':'已確認登入，可以讀取貼文。',
  'expired':'登入資料已失效，請重新登入。',
  'candidate-rejected':'未能確認新的登入資料，原有登入資料已保留。',
  'candidate-unverified':'未能確認登入資料，請稍後再試。',
  'credential-save-failed':'未能儲存新的登入資料，原有登入資料已保留。',
  'no-target':'請先新增此平台的備份帳戶，再驗證登入資料。',
  'not-captured':'未取得登入資料。請確認已在網站完成登入。',
  'capture-failed':'未能讀取或保存登入資料。請開啟登入視窗再試。',
  'page-failed':'未能開啟網站登入頁。請檢查網絡，再開啟登入視窗。',
  access:'平台拒絕下載工具存取。請確認登入已完成，再按「重新檢查」。',
  'partial-access':'已讀取部分貼文，但驗證有缺漏。請按「重新檢查」。',
  'posts-access':'已讀取 X 貼文，但回覆清單仍未能核對。',
  'reels-access':'已讀取 IG Reels，但一般貼文清單仍未能核對。',
  'videos-access':'公開影片可以讀取。平台完整清單仍受限，相片未能核對。',
  'videos-empty-body':'公開影片可以讀取。TikTok 返回給 App 的帳戶清單回應無內容，相片清單未能核對。',
  'tiktok-empty-body':labels['tiktok-empty-body'],
  empty:'驗證時未讀取到貼文。請確認備份帳戶有可存取的貼文。',
  timeout:'下載工具檢查逾時。請稍後按「重新檢查」。',
  unverified:'下載工具未能核對貼文。請稍後按「重新檢查」。',
  network:labels.network,'rate-limit':labels['rate-limit'],'missing-tool':labels['missing-tool'],
  'outdated-tool':labels['outdated-tool'],
  extractor:labels.extractor,forbidden:'已保留登入資料。平台拒絕下載工具讀取清單（HTTP 403）。',
  'profile-unverified':'已保留登入資料。下載工具仍無法讀取此帳戶的清單。',
  'ig-web-unverified':'已保留登入資料。Instagram Web 未能提供可核對的貼文清單。',
  'ig-web-bootstrap':labels['ig-web-bootstrap'],
  'ig-web-query':labels['ig-web-query'],
  'ig-web-identity':labels['ig-web-identity'],
  'reels-unverified':labels['reels-unverified'],
  'stories-unverified':labels['stories-unverified'],
  'highlights-unverified':labels['highlights-unverified']
};
Object.assign(translations.en,{
  [labels['media-invalid']]:'The media file is incomplete. Download it again.',
  [labels['media-unverified']]:'Media file integrity could not be verified.',
  [labels['quality-upgrade-failed']]:'Higher quality could not be retrieved. The existing file was kept.',
  [labels['archive-inconsistent']]:'Archive files are out of sync. Run the update again.',
  [labels['archive-conflict']]:'A conflicting archive folder was found. Existing content was kept.',
  [labels['content-unverified']]:'Some post content could not be verified. Existing text was kept.',
  '只補缺漏':'Retry Missing Items',
  '只重試已知未完成項目，不會下載新貼文。':'Retry known incomplete items without downloading new posts.',
  '目前沒有需要補下載的項目。':'There are no incomplete items to retry.',
  '正在補下載未完成項目':'Retrying incomplete items',
  '正在將貼文移至垃圾桶':'Moving posts to Trash',
  '請等待刪除操作完成後再試。':'Wait for the deletion to finish and try again.',
  '貼文資料夾已變更，請重新整理列表後再試。':'The post folder has changed. Refresh the list and try again.',
  '正在停止工作及整理暫存檔案':'Stopping the operation and cleaning up temporary files',
  [labels['listing-incomplete']]:'The listing could not be fully verified. Retrieved content will be kept.',
  [labels['post-incomplete']]:'Some content in this post could not be retrieved or verified.',
  [labels['history-pending']]:'Some dates still have incomplete items. The next update will check them again.',
  [labels['listing-order-unverified']]:'The platform did not provide a verifiable date range.',
  [labels['media-rate-limit']]:'Media downloads are temporarily limited. Completed files will be kept.',
  [labels['range-changed']]:'The backup scope changed. Click Update to verify it.',
  [loginCopy['posts-access']]:'X posts were read, but the replies listing could not be verified.',
  [loginCopy['reels-access']]:'IG Reels were read, but the regular post listing could not be verified.',
  [loginCopy['videos-access']]:'Public videos can be read. The full listing is still restricted and photos could not be verified.',
  [loginCopy['videos-empty-body']]:'Public videos can be read. TikTok returned an empty account listing response to the app; photo posts could not be verified.',
  [labels['tiktok-empty-body']]:'TikTok returned an empty response for the account listing; photo posts could not be verified.',
  [loginCopy.forbidden]:'Login data kept. The platform denied the download tool from reading the listing (HTTP 403).',
  [loginCopy['profile-unverified']]:'Login data kept. The download tool still could not read this account\'s listing.',
  [loginCopy['ig-web-unverified']]:'Login data kept. Instagram Web could not provide a verifiable post listing.',
  [loginCopy['public-access']]:'Public posts are accessible. Sign-in has not been verified.',
  [loginCopy['authenticated-access']]:'Sign-in verified. Posts are accessible.',
  [loginCopy['expired']]:'Your sign-in has expired. Sign in again.',
  [loginCopy['candidate-rejected']]:'The new sign-in could not be verified. Existing login data was kept.',
  [loginCopy['candidate-unverified']]:'Sign-in could not be verified. Try again later.',
  [loginCopy['credential-save-failed']]:'New login data could not be saved. Existing login data was kept.',
  [loginCopy['no-target']]:'Add a backup account for this platform before verifying sign-in.',
  [loginCopy['not-captured']]:'No login data captured. Make sure you finished signing in on the site.',
  [loginCopy['capture-failed']]:'Could not read or save login data. Open the sign-in window and try again.',
  [loginCopy['page-failed']]:'Could not open the sign-in page. Check your network and try again.',
  [loginCopy.access]:'The platform denied download tool access. Confirm sign-in is complete and click "Recheck".',
  [loginCopy['partial-access']]:'Some posts were read, but verification is incomplete. Click "Recheck".',
  [loginCopy.empty]:'No posts were found during verification. Make sure the backup account has accessible posts.',
  [loginCopy.timeout]:'Download tool check timed out. Click "Recheck" later.',
  [loginCopy.unverified]:'Download tool could not verify posts. Click "Recheck" later.',
  [labels.access]:'Some content requires signing in to access.',
  [labels.network]:'Unable to connect to the platform. Check your network and try again.',
  [labels['rate-limit']]:'The platform temporarily limited requests. Try again later.',
  [labels['missing-tool']]:'Download tools not found. Please install gallery-dl, yt-dlp, ffmpeg, and ffprobe.',
  [labels['outdated-tool']]:'gallery-dl is outdated. Please update to version 1.32.22 or newer and try again.',
  [labels.forbidden]:'The platform denied access (HTTP 403).',
  [labels['profile-unverified']]:'The platform could not provide the listing for this account. Check the handle and login status.',
  [labels['ig-web-unverified']]:'Instagram Web could not provide a verifiable post listing.',
  [labels['ig-web-bootstrap']]:'The Instagram home page is missing the login data required to read the listing.',
  [labels['ig-web-query']]:'Instagram responded, but the post listing format could not be verified.',
  [labels['ig-web-identity']]:'Could not verify the target account identity from the Instagram post listing.',
  [labels['replies-unverified']]:'Attempted to read public posts, but the replies listing could not be verified.',
  [labels['x-date-unverified']]:'X could not verify the post listing for the selected dates.',
  [labels['photos-unverified']]:'Could not verify the full photo listing. Already backed-up photos and videos will be kept.',
  [labels.extractor]:'Could not retrieve content. Try again later or check your download tools.',
  [labels.identity]:'The source account identity changed. Please verify the handle.',
  [labels['unknown-date']]:'Some items have an unknown date and could not be matched to the date range.',
  [labels.unavailable]:'Some items could not be retrieved again.',
  [labels.unverified]:'The content returned by the platform could not be verified.',
  [labels['unverified-empty']]:'Listing could not be verified. No posts retrieved yet.',
  [labels['reels-unverified']]:'Could not verify the Reels listing. Regular posts are unaffected.',
  [labels['stories-unverified']]:'Could not verify Stories this time. Expired stories not saved to Highlights cannot be recovered.',
  [labels['highlights-unverified']]:'Could not verify the Highlights listing. Regular posts are unaffected.',
  [labels['ig-scopes-pending']]:'Regular posts have finished loading. Click "Update" again to fetch Reels, Stories, and Highlights with the updated method.'
});
Object.assign(translations.ja,{
  [labels['media-invalid']]:'メディアファイルが不完全です。再ダウンロードしてください。',
  [labels['media-unverified']]:'メディアファイルの完全性を確認できませんでした。',
  [labels['quality-upgrade-failed']]:'より高画質のファイルを取得できなかったため、既存のファイルを保持しました。',
  [labels['archive-inconsistent']]:'保存データが同期されていません。もう一度更新してください。',
  [labels['archive-conflict']]:'保存先に競合するフォルダーがあります。既存の内容は保持されました。',
  [labels['content-unverified']]:'投稿内容の一部を確認できなかったため、既存のテキストを保持しました。',
  '只補缺漏':'未完了分のみ再試行',
  '只重試已知未完成項目，不會下載新貼文。':'既知の未完了項目のみ再試行します。新しい投稿はダウンロードしません。',
  '目前沒有需要補下載的項目。':'再試行が必要な項目はありません。',
  '正在補下載未完成項目':'未完了の項目を再取得しています',
  '正在將貼文移至垃圾桶':'投稿をゴミ箱に移動しています',
  '請等待刪除操作完成後再試。':'削除が完了してからもう一度お試しください。',
  '貼文資料夾已變更，請重新整理列表後再試。':'投稿フォルダーが変更されました。一覧を更新してから再試行してください。',
  '正在停止工作及整理暫存檔案':'処理を停止し、一時ファイルを整理しています',
  [labels['listing-incomplete']]:'一覧を完全に確認できませんでした。取得済みの内容は保持されます。',
  [labels['post-incomplete']]:'この投稿には取得または確認できなかった内容があります。',
  [labels['history-pending']]:'一部の日付に未完了の項目があります。次回の更新で再確認します。',
  [labels['listing-order-unverified']]:'対象期間を完全に確認できませんでした。',
  [labels['media-rate-limit']]:'メディアのダウンロードが一時的に制限されています。取得済みのファイルは保持されます。',
  [labels['range-changed']]:'対象期間が変更されました。「更新」で新しい期間を確認してください。',
  [loginCopy['posts-access']]:'X の投稿は取得できました。返信一覧は未確認です。',
  [loginCopy['reels-access']]:'Instagram のリールは取得できました。通常の投稿は未確認です。',
  [loginCopy['videos-access']]:'公開動画は取得できました。全投稿一覧は制限されており、画像投稿は未確認です。',
  [loginCopy['videos-empty-body']]:'公開動画は取得できました。TikTok の投稿一覧の応答が空で、画像投稿は未確認です。',
  [labels['tiktok-empty-body']]:'TikTok の投稿一覧の応答が空で、画像投稿は未確認です。',
  [loginCopy.forbidden]:'ログイン情報は保持されています。投稿一覧の取得が拒否されました（HTTP 403）。',
  [loginCopy['profile-unverified']]:'ログイン情報は保持されています。対象の投稿一覧を取得できませんでした。',
  [loginCopy['ig-web-unverified']]:'ログイン情報は保持されています。Instagram Web の投稿一覧を確認できませんでした。',
  [loginCopy['public-access']]:'公開投稿は取得できます。ログイン状態は未確認です。',
  [loginCopy['authenticated-access']]:'ログインを確認しました。投稿を取得できます。',
  [loginCopy['expired']]:'ログイン情報の有効期限が切れています。再ログインしてください。',
  [loginCopy['candidate-rejected']]:'新しいログイン情報を確認できなかったため、既存のログイン情報を保持しました。',
  [loginCopy['candidate-unverified']]:'ログイン情報を確認できませんでした。時間をおいて再試行してください。',
  [loginCopy['credential-save-failed']]:'新しいログイン情報を保存できなかったため、既存のログイン情報を保持しました。',
  [loginCopy['no-target']]:'このサービスのバックアップ対象を追加してからログイン情報を確認してください。',
  [loginCopy['not-captured']]:'ログイン情報を取得できませんでした。サイトでログインを完了してください。',
  [loginCopy['capture-failed']]:'ログイン情報を読み込めないか保存できません。ログイン画面を開き直してください。',
  [loginCopy['page-failed']]:'ログインページを開けません。接続を確認してから再試行してください。',
  [loginCopy.access]:'ダウンロードツールのアクセスが拒否されました。ログインを確認してから再試行してください。',
  [loginCopy['partial-access']]:'一部の投稿のみ確認できました。再確認してください。',
  [loginCopy.empty]:'投稿を確認できませんでした。対象に閲覧可能な投稿があるかご確認ください。',
  [loginCopy.timeout]:'確認がタイムアウトしました。時間をおいて再確認してください。',
  [loginCopy.unverified]:'ダウンロードツールで投稿を確認できませんでした。時間をおいて再確認してください。',
  [labels.access]:'一部の内容を取得するにはログインが必要です。',
  [labels.network]:'サービスに接続できません。ネットワークを確認してください。',
  [labels['rate-limit']]:'サービスが一時的にリクエストを制限しています。時間をおいて再試行してください。',
  [labels['missing-tool']]:'gallery-dl、yt-dlp、ffmpeg、ffprobe をインストールしてください。',
  [labels['outdated-tool']]:'gallery-dl のバージョンが古いため、1.32.22 以降に更新してから再度お試しください。',
  [labels.forbidden]:'サービスからアクセスを拒否されました（HTTP 403）。',
  [labels['profile-unverified']]:'投稿一覧を取得できません。アカウント名とログイン状態をご確認ください。',
  [labels['ig-web-unverified']]:'Instagram Web の投稿一覧を確認できませんでした。',
  [labels['ig-web-bootstrap']]:'Instagram のホームで投稿一覧に必要なログイン情報を確認できませんでした。',
  [labels['ig-web-query']]:'Instagram の応答はありましたが、投稿一覧の形式を確認できませんでした。',
  [labels['ig-web-identity']]:'Instagram の投稿一覧で対象アカウントを確認できませんでした。',
  [labels['replies-unverified']]:'公開投稿の取得を試みました。返信一覧は確認できませんでした。',
  [labels['x-date-unverified']]:'指定期間の X の投稿一覧を確認できませんでした。',
  [labels['photos-unverified']]:'画像投稿の全件は未確認です。保存した画像と動画は保持されます。',
  [labels.extractor]:'取得できませんでした。時間をおくか、ダウンロードツールを確認してください。',
  [labels.identity]:'対象アカウントの識別情報が変更されました。アカウント名をご確認ください。',
  [labels['unknown-date']]:'一部の項目は日付が不明なため、期間指定を適用できませんでした。',
  [labels.unavailable]:'一部の項目を再取得できませんでした。',
  [labels.unverified]:'サービスから返された内容を確認できませんでした。',
  [labels['unverified-empty']]:'投稿一覧を確認できませんでした。投稿は取得されていません。',
  [labels['reels-unverified']]:'リール一覧は確認できませんでした。通常の投稿一覧には影響しません。',
  [labels['stories-unverified']]:'ストーリーズは確認できませんでした。期限が切れてハイライトにない内容は取得できません。',
  [labels['highlights-unverified']]:'ハイライト一覧は確認できませんでした。通常の投稿一覧には影響しません。',
  [labels['ig-scopes-pending']]:'通常の投稿一覧は最後まで読めました。「更新」でリール、ストーリーズ、ハイライトを読み直します。'
});
const neutralLoginStates=new Set(['anonymous','waiting','checking','saved','no-target','public-access']);
const verifiedLoginStates=new Set(['authenticated-access','connected']);
const loginClass=status=>verifiedLoginStates.has(status)?'success':neutralLoginStates.has(status)?'':'warning';
function visibleReasons(report) {
  const reasons=report?.reasons||[];
  if(report?.rangeChanged)return ['range-changed',...reasons];
  if(report?.coverageVersion || report?.igScopes)return reasons;
  const postsReady=['end','caught-up','date-cutoff'].includes(report?.igScan?.stop) && report.igScan.posts>0;
  if(!postsReady || report.igScan.stop!=='end')return reasons;
  const stale=reasons.some(reason=>['profile-unverified','extractor','unverified'].includes(reason));
  const rest=reasons.filter(reason=>!['profile-unverified','extractor','unverified'].includes(reason));
  return stale?[...rest,'ig-scopes-pending']:rest;
}
labels.expired=loginCopy.expired;
const messages={
  'pending-quality-title':['畫質待核實','Quality unverified','画質未確認'],
  'pending-date-title':['Reels 日期待核實','Reels dates unverified','リールの公開日が未確認'],
  'ig-reels-estimated-older':['{count} 項 Reels 缺少發佈日期，推算早於起始日。','Reels without a publication date: {count}. Their IDs suggest they predate the start date.','リール {count} 件は公開日が不明で、開始日より前と推定されます。'],
  'ig-story-video-size':['Stories 中有 {count} 條影片缺少來源解像度，未能核實最高畫質。','Story videos without source dimensions: {count}. Highest quality unverified.','ストーリーズの動画 {count} 件は配信元の解像度が不明で、最高画質を確認できません。'],
  'saved-video-quality':['已保存 {count} 個影片檔，最高畫質待核實','Videos saved: {count}. Highest quality unverified.','動画 {count} 件を保存済み。最高画質は未確認です。'],
  'pending-quality-count':['畫質待核實（檔）','Quality unverified','画質未確認（件）'],
  'pending-quality-posts':['已保存、畫質待核實的貼文','Saved posts with unverified video quality','動画の画質が未確認の保存済み投稿'],
  'unlinked-items':['清單中有 {count} 項未取得原文連結。','Original links were unavailable for {count} listing items.','一覧の {count} 件で投稿リンクを取得できませんでした。'],
  'listing-interrupted':['清單讀取中斷，請稍後再更新以核對其餘貼文。','The listing was interrupted. Update again later to check the remaining posts.','一覧の取得が中断されました。後でもう一度更新して残りの投稿を確認してください。'],
  'ig-unknown-date':['日期未核實 {count} 項（不計入受限）','Unverified dates: {count} (excluded from Limited)','日付未確認 {count} 件（制限件数に含めません）'],
  'ig-estimated-older':['其中 {count} 項按編號推算早於起始日，已略過詳情','Of these, {count} appear older than the start date based on their IDs. Details skipped.','うち {count} 件は ID から開始日より前と推定し、詳細の取得を省略しました'],
  'ig-invalid-details':['IG 未有提供可讀取的詳情 {count} 項，請稍後再更新。','Instagram returned unreadable details for {count} items. Update again later.','Instagram の詳細を読み取れなかった項目が {count} 件あります。後でもう一度更新してください。'],
  'date-manual':['未能開啟日曆。請手動輸入日期，格式為 DD/MM/YYYY。','The calendar could not open. Enter the date manually as DD/MM/YYYY.','カレンダーを開けませんでした。DD/MM/YYYY の形式で日付を手入力してください。'],
  'credential-temp-failed':['未能建立安全的暫存空間。請檢查系統權限後再試。','Could not create a private temporary folder. Check system permissions and try again.','安全な一時フォルダーを作成できませんでした。システムの権限を確認して再試行してください。'],
  'unsafe-address':['未能安全連接指定來源，已停止請求。請檢查連結及網絡設定。','The request stopped because the destination was unsafe. Check the link and network settings.','接続先の安全性を確認できないため、通信を停止しました。リンクとネットワーク設定を確認してください。'],
  'work-limit':['已達處理上限。已保留取得的內容，部分資料仍未核實。','A processing limit was reached. Retrieved content was kept, but some items remain unverified.','処理上限に達しました。取得済みの内容は保持しましたが、一部の項目は未確認です。'],
  'export-incomplete':['貼文檔案不完整或已變更，未能另存。請重新掃描並補下載缺少的檔案。','The post could not be exported because files are missing or changed. Rescan and download any missing files.','ファイルが不足または変更されたため、投稿を保存できませんでした。再スキャンし、不足分を再取得してください。'],
  'card-media-missing':['媒體缺失或未下載','Media missing or not downloaded','メディア不足・未ダウンロード'],
  'card-media-invalid':['媒體檔案損壞','Damaged media','メディア破損'],
  'card-media-unverified':['媒體完整性未核實','Media integrity unverified','メディアの完全性未確認'],
  'card-content-unverified':['文字未核實','Text unverified','本文未確認'],
  'card-alt-unverified':['ALT 未核實','ALT unverified','ALT 未確認'],
  'card-quality-upgrade-failed':['畫質升級失敗','Quality upgrade failed','高画質版の取得失敗'],
  'card-quality-unverified':['圖片畫質未核實','Image quality unverified','画像の画質未確認'],
  'card-video-quality-unverified':['影片畫質未核實','Video quality unverified','動画の画質未確認'],
  'card-audio-unverified':['音軌未核實','Audio unverified','音声未確認'],
  'card-metadata-corrupt':['貼文記錄損壞','Damaged post record','投稿データ破損'],
  'card-metadata-changed':['貼文記錄已變更，請重新掃描','Post record changed. Rescan.','投稿データが変更されました。再スキャンしてください。'],
  'card-metadata-missing':['缺少貼文記錄','Missing post record','投稿データなし'],
  'card-storage':['儲存位置無法讀取','Storage unavailable','保存先を読み取れません'],
  'card-unknown':['部分內容未能核對','Some content unverified','一部の内容が未確認'],
  'library-issues':[
    '部分備份無法完整顯示。記錄損壞 {corrupt}、不支援的版本 {unsupported}、缺少檔案 {missing}、無法讀取 {unavailable}。請檢查檔案及權限後重新掃描。',
    'Some backups could not be fully displayed. Damaged records {corrupt}, unsupported versions {unsupported}, missing files {missing}, unreadable items {unavailable}. Check files and permissions, then rescan.',
    '一部のバックアップを完全に表示できません。破損した記録 {corrupt} 件、未対応のバージョン {unsupported} 件、ファイル不足 {missing} 件、読み取り不可 {unavailable} 件。ファイルと権限を確認して再スキャンしてください。'
  ],
  'retry-save':['重試儲存','Retry Save','保存を再試行'],
  'save-failed':['工作結果尚未儲存。請檢查磁碟空間及權限，然後重試儲存或再次退出。','Results have not been saved. Check disk space and permissions, then retry saving or quit again.','処理結果を保存できませんでした。空き容量と権限を確認し、保存または終了を再試行してください。'],
  interrupted:['上次工作中斷，結果可能不完整。請檢查備份並手動更新。','The last operation was interrupted. Results may be incomplete. Check your backup and update manually.','前回の処理が中断されました。バックアップを確認し、手動で更新してください。'],
  aborted:['登入狀態已更改，請確認登入後再試。','Your sign-in changed. Check your sign-in and try again.','ログイン状態が変わりました。ログインを確認してから再試行してください。'],
  'credential-cleanup-failed':[
    '暫存的登入資料可能仍在此裝置上。請關閉下載工具，稍後重新開啟應用程式再試。若問題持續，請在平台撤銷相關登入。',
    'Temporary sign-in data may remain on this device. Close the download tools and reopen the app later. If this persists, revoke the session on the platform.',
    '一時的なログイン情報がこの端末に残っている可能性があります。ダウンロードツールを閉じ、後でアプリを再度開いてください。問題が続く場合は、各サービスで該当のセッションを終了してください。'
  ],
  selectAllMatching:['全選目前結果','Select All Matching Posts','絞り込み結果をすべて選択'],
  language:['語言','Language','言語'],
  'tool-capability-unverified':['未能確認下載工具是否支援完整貼文及回覆清單，請更新下載工具。','Could not verify support for the full post and reply listing. Update the download tool.','投稿と返信の一覧に対応しているか確認できませんでした。ダウンロードツールを更新してください。'],
  'audio-unverified':['未能確認影片音訊是否完整。','Video audio could not be fully verified.','動画の音声が完全か確認できませんでした。'],
  'video-quality-unverified':['未能確認影片的最高畫質，已保留可用檔案。','The highest video quality could not be verified. The available file was kept.','動画の最高画質を確認できなかったため、取得できたファイルを保持しました。'],
  'selection-expired':['選取結果已變更，請重新整理列表並再次選取。','The selection has changed. Refresh the list and select the posts again.','選択結果が変更されました。一覧を更新して選び直してください。'],
  'deletion-incomplete':['部分貼文未能移至垃圾桶，請重新整理列表後檢查。','Some posts could not be moved to Trash. Refresh the list to review them.','一部の投稿をゴミ箱に移動できませんでした。一覧を更新して確認してください。'],
  'library-detail-failed':['未能讀取貼文詳情，請重新整理列表後再試。','Could not load post details. Refresh the list and try again.','投稿の詳細を読み込めませんでした。一覧を更新して再試行してください。'],
  deleteProgress:['正在處理第 {current}／{total} 篇貼文','Processing post {current} of {total}','{total} 件中 {current} 件目を処理しています'],
  'accounts-total':['共 {count} 戶','{count} accounts','全 {count} 件'],
  'accounts-total-one':['共 1 戶','1 account','全 1 件'],
  'accounts-showing':['顯示 {shown} / {total} 戶','Showing {shown} of {total}','{shown} / {total} 件表示'],
  'issue-failed-short':['{count} 項失敗','{count} failed','{count} 件失敗'],
  'issue-limited-short':['{count} 項受限','{count} limited','{count} 件制限'],
  'library-match-count':['符合 {count} 篇貼文','{count} matching posts','該当 {count} 件'],
  'library-match-count-one':['符合 1 篇貼文','1 matching post','該当 1 件']
};
for(const [key,[zh,en,ja]] of Object.entries(messages)){
  labels[key]=zh;
  translations.en[zh]=en;
  translations.ja[zh]=ja;
}
const uiCopy=[
  ['單篇備份','Single Post','単一投稿'],
  ['貼上 X、Instagram 或 TikTok 貼文連結','Paste an X, Instagram, or TikTok post link','X、Instagram、TikTok の投稿リンクを貼り付け'],
  ['僅手動更新','Manual updates only','手動更新のみ'],
  ['尚未執行備份','Not backed up yet','未実行'],
  ['更新此帳戶','Update this account','このアカウントを更新'],
  ['檢查新貼文與內容變更','Check for new posts and content changes','新しい投稿と内容の変更を確認'],
  ['重試未完成項目','Retry incomplete items','未完了項目を再試行'],
  ['跳過已完整備份的媒體','Skips already complete media','完了済みのメディアはスキップ'],
  ['上次備份結果','Last Backup Results','前回のバックアップ結果'],
  ['香港時間','HKT','香港時間'],
  ['此平台尚未有備份帳戶。','No backup accounts for this platform yet.','このサービスのバックアップ対象はまだありません。'],
  ['顯示全部平台','Show All Platforms','すべてのサービスを表示'],
  ['收起結果','Hide Results','結果を閉じる'],
  ['請選擇其他平台，或新增備份帳戶。','Choose another platform or add a backup account.','別のサービスを選択するか、アカウントを追加してください。'],
  ['新增帳戶後，您可以在此設定備份範圍、手動更新及查看結果。','Add an account to set a date range, start a backup and view results here.','アカウントを追加すると、ここで期間の設定、手動更新、結果の確認ができます。'],
  ['X 貼文及回覆','X posts and replies','X の投稿と返信'],
  ['Instagram 貼文、Reels、Stories 與精選','Instagram posts, Reels, Stories, and Highlights','Instagram の投稿・リール・ストーリーズ・ハイライト'],
  ['TikTok 影片與相片貼文','TikTok video and photo posts','TikTok の動画と画像投稿'],
  ['瀏覽來源','Browse Source','参照先'],
  ['至','to','〜'],
  ['設定項目','Sections','設定項目'],
  ['使用提示','Notes','使い方のヒント'],
  ['登入帳戶與備份對象','Sign-In vs. Backup Targets','ログインとバックアップ対象'],
  ['登入讓程式讀取您有權查看的內容。要備份指定帳戶，請前往「備份帳戶」將其加入清單。','Signing in lets the app read content you have permission to view. To back up a specific account, add it in Accounts.','ログインにより閲覧権限のある内容を取得できます。保存したいアカウントは「バックアップ対象」から追加してください。'],
  ['手動開始備份','Manual Backups Only','手動バックアップ'],
  ['登入後不會自動備份。請前往「備份帳戶」選擇要更新的帳戶，或貼上連結備份單篇貼文。','Signing in does not start automatic backups. Go to Accounts to update an account or back up a single post by link.','ログインしても自動バックアップは始まりません。「バックアップ対象」から更新するか、リンクを貼って単一投稿を保存してください。'],
  ['更換登入資料','Updating Sign-In Data','ログイン情報の更新'],
  ['程式會先以新登入資料驗證讀取貼文，通過後才會儲存；驗證失敗時保留原有資料。清除登入資料不會刪除已備份的檔案。','New sign-in data is verified by reading posts before saving; existing data is kept if verification fails. Clearing sign-in data does not delete backed-up files.','新しいログイン情報は投稿の取得を確認してから保存されます。確認に失敗した場合は元の情報を保持します。消去しても保存済みファイルは削除されません。'],
  ['登入資料只會加密儲存在本機','Sign-in data is stored encrypted locally only','ログイン情報はこの端末内に暗号化して保存'],
  ['檢查各平台的登入狀態，或更改日後備份的儲存位置。','Review platform sign-in status or change the storage location for future backups.','各サービスのログイン状態の確認と、今後のバックアップ保存先の変更を行えます。'],
  ['每個平台可用一個登入身份備份多個帳戶','One sign-in per platform can back up multiple accounts','各サービス1つのログインで複数アカウントに対応'],
  ['手動貼上登入資料','Manual login data paste','手動でログイン情報を貼り付け'],
  ['獨立登入視窗','Dedicated sign-in window','専用のログイン画面'],
  ['如需切換帳戶或更新憑證，請按「貼上 X 登入資料」。','To switch accounts or refresh credentials, click "Paste X Login Data".','アカウントの切り替えや更新には「X のログイン情報を貼り付ける」を押してください。'],
  ['在網站視窗完成登入後，程式會自動驗證是否可讀取貼文。','After signing in via the site window, the app automatically verifies post access.','サイト画面でログインすると、投稿の取得可否を自動的に確認します。'],
  ['可先按「重新檢查」確認公開貼文讀取狀態；若受限，請開啟登入視窗。','Click "Recheck" first to test public post access; open the sign-in window if restricted.','まず「再確認」で公開投稿の取得を試せます。制限される場合はログイン画面を開いてください。'],
  ['沒有可清除的登入資料','No stored login data to clear','消去できるログイン情報はありません'],
  ['適用於帳戶和單篇備份','Applies to account and single-post backups','アカウントと単一投稿の保存先に適用'],
  ['目前的資料夾','Current Folder','現在のフォルダー'],
  ['要查看舊備份，請前往「已下載內容」，按「選擇瀏覽來源」再選取原來的資料夾。','To view earlier backups, go to Library, click "Choose Folder", and select the previous folder.','以前のバックアップを見るには、「ライブラリ」の「フォルダーを選択」から元のフォルダーを指定してください。']
];
for(const [zh,en,ja] of uiCopy){
  translations.en[zh]=en;
  translations.ja[zh]=ja;
}
function loginPresentation(status){
  const className=loginClass(status);
  return {className,warning:className==='warning',authenticated:className==='success'};
}
function cardIssueLabels(post){
  const reasons=Array.isArray(post.issues)?post.issues:[];
  const keys=reasons.length?reasons:post.missing?['media-missing']:post.hasError?['unknown']:[];
  return [...new Set(keys.map(reason=>labels['card-'+reason]||labels['card-unknown']))];
}
const isLanguage=lang=>['zh-Hant','en','ja'].includes(lang);
function createTranslator(lang,context={}){
  const state={accounts:[],...context,lang};
  const pick=table=>table[lang]??table['zh-Hant'];
  const tr=value=>translations[lang]?.[value]??value;
  const format=(key,params)=>tr(labels[key]).replace(/\{(\w+)\}/g,(_,name)=>String(params[name]));
function cooldownStatusLabel(paused=false){
  return paused
    ? pick({
      'zh-Hant':'已暫停（X 冷卻等待中）',
      en:'Paused (X cooling down)',
      ja:'一時停止中（X リクエスト制限の待機中）'
    })
    : pick({
      'zh-Hant':'X 暫時限流，冷卻等待中',
      en:'X temporarily rate-limited; cooling down',
      ja:'X が一時的にリクエスト制限中です。待機中'
    });
}
function cooldownCountdownSuffix(until,paused=false,now=Date.now()){
  const countdown=formatCooldownCountdown(until,now);
  if(!countdown)return '';
  return paused
    ? pick({
      'zh-Hant':`（剩餘 ${countdown}）`,
      en:` (${countdown} remaining)`,
      ja:`（残り ${countdown}）`
    })
    : pick({
      'zh-Hant':`（剩餘 ${countdown} 後自動重試）`,
      en:` (auto-retrying in ${countdown})`,
      ja:`（残り ${countdown} で自動再試行）`
    });
}
function isAccountCooldownPaused(accountKey){
  if(!state.job?.paused)return false;
  if(accountKey && state.job.cooldown?.accountKey)return state.job.cooldown.accountKey===accountKey;
  return state.job.phase==='cooldown';
}
function cooldownReportMessage(until,span='',paused=false,now=Date.now()){
  const prefix=pick({'zh-Hant':'X 歷史搜尋 · ',en:'X History Search · ',ja:'X 履歴検索 · '});
  return prefix+cooldownStatusLabel(paused)+cooldownCountdownSuffix(until,paused,now)+span;
}
function jobCooldownUntil(j){
  return j?.cooldown?.until || j?.cooldownUntil || null;
}
function jobStatusLabel(j){
  if(j.stopping)return tr(labels['stopping-operation']);
  if(j.phase==='paused')return tr('已暫停');
  if(j.paused && j.phase==='cooldown')return cooldownStatusLabel(true);
  if(j.paused)return tr('等待目前檔案完成');
  if(j.phase==='cooldown')return cooldownStatusLabel(false);
  if(j.retry)return tr(labels.retrying);
  return tr({reading:j.single?'正在讀取貼文':'正在核對帳戶清單',saving:'正在保存貼文與媒體'}[j.phase]||'正在檢查儲存位置');
}
function secondaryCooldownText(j,now=Date.now()){
  if(!j || j.stopping || j.phase==='cooldown' || !j.cooldown?.until)return '';
  const handle=j.cooldown.handle || state.accounts.find(a=>a.key===j.cooldown.accountKey)?.handle;
  const prefix=handle ? `@${handle} · ` : '';
  return prefix+cooldownStatusLabel(Boolean(j.paused))+cooldownCountdownSuffix(j.cooldown.until,Boolean(j.paused),now);
}

  return {tr,pick,format,jobStatusLabel,jobCooldownUntil,secondaryCooldownText,cooldownStatusLabel,
    cooldownReportMessage,cooldownCountdownSuffix,isAccountCooldownPaused};
}
function createRequestGuard(){
  let latest=0;
  return {start(){const n=++latest;return ()=>latest===n;},cancel(){latest++;}};
}
return {translations,labels,pageTitles,phases,metrics,loginCopy,libraryTypes,loginClass,loginPresentation,cardIssueLabels,
  visibleReasons,createTranslator,formatCooldownCountdown,isLanguage,createRequestGuard};
});
