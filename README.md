# PDF Page Search

Windows x64とApple Silicon Mac向けのPDF検索ビューアです。PDF.js、日英OCRの実行コードと学習データ、サンプルPDFをアプリに同梱しています。PDFの描画、検索、OCR、照合は端末内で行います。

## 試用版を開く

GitHubの **Actions → Desktop builds → 対象の実行 → Artifacts** からOSに合う項目をダウンロードし、中にある配布ZIPを展開します。

- Windows x64では `PDFPageSearch.exe` を開きます。WebView2 Runtimeが入っていない場合は、同梱のMicrosoft署名付き `MicrosoftEdgeWebView2RuntimeInstallerX64.exe` をオフラインで実行してからアプリを開きます。この試用版のアプリ本体はコード署名していません。
- Apple Silicon Macでは `PDF Page Search.app` を開きます。macOS 13以降が対象です。手元で確認するためのアドホック署名版で、公証は行っていません。Gatekeeperで止まった場合は、開こうとしたあとに「システム設定 → プライバシーとセキュリティ」で対象アプリの「このまま開く」を選びます。

## PDFを検索する

1. 「PDFを開く」かドラッグ＆ドロップでPDFを開きます。右ペインに原本を表示し、文字レイヤーからテキストを読み取れないページにはOCRをかけます。初期設定は日本語・英語です。
2. 左ペインで検索します。中央と右にはヒットしたページだけが原本順に並びます。中央の結果を選ぶと右の原本ページへ移動し、右をスクロールすると中央の選択も追従します。「全ページ」で絞り込みを解除できます。
3. 「TXTを書き出す」で、原本のページ番号と検索用テキストを保存します。次回は元のPDFとTXTを一緒にドロップするか、「PDFを開く」で2ファイルを同時に選択します。照合が通るとTXTの解析結果を使います。中断中に書き出したTXTの残りは「解析を再開」で処理できます。TXTと端末内の解析キャッシュには原本の記載が含まれます。
4. 別のPDFのTXTを選ぶと、画面上部に照合エラーが表示されます。

「サンプルを開く」で同梱のサンプルを開けます。「許可更新年月日」を検索すると1・4・6ページがヒットします。4ページ目には文字レイヤーがなく、OCRで見つかります。

OCRは文字レイヤーからテキストを抽出できないページが対象です。文字レイヤーと画像文字が混在するページでは画像部分を読み取りません。パスワード入力画面はありません。

## ビルド

Node.js 24、Python 3.12、Rust stableを用意します。WindowsではVisual Studio Build Toolsの「C++によるデスクトップ開発」、MacではXcode Command Line Toolsも用意します。

```sh
npm ci
python scripts/prepare_frontend.py
```

環境によっては `python3` を使ってください。生成スクリプトはルートの `PDFPageSearch-portable.zip` にある実行用HTMLから元のPDF.jsとOCRを取り出し、`frontend/` の画面・検索コード、サンプル、ライセンスとともに `dist/` に組み込みます。

**Windows x64**

```powershell
rustup target add x86_64-pc-windows-msvc
npm run tauri -- build --no-bundle --target x86_64-pc-windows-msvc -- --locked
```

実行ファイルは `src-tauri/target/x86_64-pc-windows-msvc/release/pdf-page-search.exe` にできます。

**Apple Silicon Mac**

```sh
rustup target add aarch64-apple-darwin
APPLE_SIGNING_IDENTITY=- npm run tauri -- build --bundles app --target aarch64-apple-darwin -- --locked
```

アプリは `src-tauri/target/aarch64-apple-darwin/release/bundle/macos/PDF Page Search.app` にできます。

配布ZIPの作成手順は `.github/workflows/desktop.yml` にあります。既定ブランチにワークフローが入ったあとは、Actions画面の **Run workflow** からも実行できます。

Actionsは配布ZIPのアップロード後、検証用ビルドのネイティブウィンドウでサンプル検索とTXTの往復を実行します。検証ではファイルダイアログに代えてテスト用ファイルを渡します。配布版にはこの検証機能を含めていません。
