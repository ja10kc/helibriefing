# 山岳救助 出動前ブリーフィング

消防航空隊の出動前ブリーフィング用Webアプリ（インストール不要・外部ライブラリなし）。
PC（USBから index.html を開く）でも、iPad（GitHub Pages のURLをSafariで開く）でも同じように使えます。

## ファイル
| ファイル | 内容 |
|---|---|
| index.html | 画面 |
| style.css | 見た目（PC・iPad・印刷） |
| app.js | 処理（計算・地図・空域・気象・KML・QR） |
| hbcloud.js | 送受信（📡 Firebase）。ナビアプリ（rescue-nav）にも同じファイルを置く |
| firebase_rules.json | Firebase Realtime Database のルール（コンソールに貼り付け） |
| config.js | 設定（拠点・病院・ドッキングポイント・巡航速度・燃料など）※ここだけ編集 |
| icon.png | iPadのホーム画面アイコン |
| 使い方マニュアル.txt | 操作説明 |

## GitHub Pages での公開手順
1. GitHub でリポジトリを作成し、上記ファイルをすべてアップロード（フォルダ直下に置く）
2. リポジトリの Settings → Pages → Branch を `main`、フォルダを `/ (root)` にして Save
3. 数分後に表示される `https://（ユーザー名）.github.io/（リポジトリ名）/` を iPad の Safari で開く
4. 共有ボタン →「ホーム画面に追加」で、アイコンから全画面で起動できます

## すでに公開済みのリポジトリを新しい版に更新する手順
1. GitHub でリポジトリを開き「Add file」→「Upload files」
2. HeliBriefing_iPad.zip を展開した中のファイル（index.html, style.css, app.js, config.js, icon.png など）をすべてドラッグ＆ドロップ（同名ファイルは上書きされます）
   ※ GitHub には必ず iPad版（HeliBriefing_iPad.zip）の index.html を使ってください。iPad版は先頭が `<html lang="ja" data-build="ipad">` になっていて、PC用の表示（右上の「📱 iPadアプリQR」、KMLの自動ダウンロード、Google Earth の設定案内）が出ません。
   ※ config.js に独自の登録（病院座標・ドッキングポイント等）をしている場合は、config.js だけはアップロードせず、GitHub 上の config.js を残してください。
     新しく増えた設定項目（takeoffMin / landingMin / handoverMin / fuelLoad / fuelUnit / fuelBurnPerHour / fuelReserveMin / fuelDensityKgPerL）は未設定でも既定値（3分 / 3分 / 10分 / 540 / ℓ / 360 / 15分 / 0.8）で動きます。
     古い config.js（enduranceMin: 75 の形式）のままでも、飛行可能時間は従来どおり75分になります
3. 「Commit changes」→ 数分後に iPad の Safari で再読み込み（ホーム画面から起動している場合は一度閉じて開き直す）
   ※ 古い表示のままのときは、Safari でページを開いて下に引っ張って再読み込み

## 送受信（📡 Firebase）
- 設定：config.js の `firebase`（apiKey・databaseURL）、`cloudTtlMin`（有効時間・既定60分）、`cloudAckAlertSec`（警報までの秒数・既定60秒）
- GitHub 上の config.js を残して更新する場合は、`firebase` の設定を GitHub 上の config.js に追加してください（未設定だと「📡 未設定」と表示され、送受信は使えません）
- Firebase コンソールの設定手順・データ形式・ナビアプリへの組み込みは「Firebase送受信仕様（hbc1）」を参照

## 設定の変更
`config.js` を GitHub 上で編集（鉛筆アイコン）→ Commit changes。数分で反映されます（iPad側は再読み込み）。

## 注意
- 無料プランの GitHub Pages は公開状態（誰でも閲覧可）になります。config.js の内容（病院・ドッキングポイントの座標等）も閲覧可能です。
- 入力した救助現場などの情報は端末内でのみ処理され、GitHub には送信されません。
- 外部データ：地理院タイル・標高・空域・地名検索（国土地理院）、METAR/TAF（MET Norway, CC BY 4.0）。
- 計算結果・気象の日本語訳・空域は参考情報です。正式な情報で確認し、最終判断は機長が行ってください。

## 登録地点・設定の保存（userdata.js）
- PC版は右上の「💾 設定を保存」で、いま開いているソフトのフォルダ（USB・デスクトップなど）に `userdata.js` を作ります（Windows の Chrome・Edge）。
- USB を別のPCに差し替えても、起動時に自動で読み込まれます。
- 新しい版に入れ替えるときは、**userdata.js を消さずに残して**ほかのファイルだけ上書きしてください（配布 zip には userdata.js は入っていません）。
- iPad版（GitHub Pages）にはこの機能はありません。
