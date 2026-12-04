# PDF Page Search

PDFの描画、検索、OCR、照合を端末内で行うデスクトップビューアです。Windows x64版には従来の日英Tesseract OCRと、手書き文字および表を認識するNDLOCR-Lite 2.0.0を同梱します。Apple Silicon Mac版ではTesseractを利用できます。

## 試用版を開く

GitHub Releasesから配布ZIPをダウンロードして展開します。Actionsから取得する場合は、**Desktop builds → 対象の実行 → Artifacts** にあるZIPを展開し、その中の配布ZIPを展開します。

- Windows x64では、展開したフォルダーの `PDFPageSearch.exe` を開きます。端末にMicrosoft Edge WebView2 Runtimeが導入済みであることが前提です。配布ZIPにはWebView2インストーラーを含めていません。両OCRの学習データとCPU実行環境は同梱済みで、Pythonの導入や初回ダウンロードは不要です。
- Apple Silicon Macでは `PDF Page Search.app` を開きます。macOS 13以降が対象です。手元で確認するためのアドホック署名版で、公証は行っていません。Gatekeeperで止まった場合は、開こうとしたあとに「システム設定 → プライバシーとセキュリティ」で対象アプリの「このまま開く」を選びます。

## PDFを検索する

1. Windows版ではPDFを開く前に「取り込み時のOCR」を選べます。初期値の「従来OCR（Tesseract）」は、テキストを抽出できないページを日本語・英語で読み取ります。「手書き・表（NDLOCR-Lite）」はページ画像から手書きと表を読み取り、元の文字レイヤーも検索に使います。選んだ方式は次に取り込むPDFに適用されます。
2. 左ペインで検索します。中央と右にはヒットしたページだけが原本順に並びます。中央の結果を選ぶと右の原本ページへ移動し、右をスクロールすると中央の選択も追従します。右ペインの「全ページ」「該当ページのみ」は検索語と結果を保持して切り替えられます。NDLOCR-Liteで表を認識したページでは「認識した表」を開くと行・列・結合セルを確認できます。セルの文字も検索対象です。失敗したページと原因は左ペインの「解析できなかった箇所」に表示します。
3. 「TXTを書き出す」で、原本のページ番号と検索用テキストを保存します。次回は元のPDFとTXTを一緒にドロップするか、「PDFを開く」で2ファイルを同時に選択します。照合が通るとTXTの解析結果を使います。NDLOCR-Liteの表構造も書き出しと再読み込みに対応しています。以前のページ別TXTも読み込めます。中断中に書き出したTXTの残りは「解析を再開」で処理できます。TXTと端末内の解析キャッシュには原本の記載が含まれます。
4. 別のPDFのTXTを選ぶと、画面上部に照合エラーが表示されます。

「サンプルを開く」で同梱のサンプルを開けます。「許可更新年月日」を検索すると1・4・6ページがヒットします。4ページ目には文字レイヤーがなく、OCRで見つかります。

手書き・表の認識結果は、スキャンの状態や用紙によって変わります。NDLOCR-Liteと同梱物の帰属・再配布条件は `licenses/NDLOCR-Lite/` を参照してください。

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

実行ファイルは `src-tauri/target/x86_64-pc-windows-msvc/release/pdf-page-search.exe` にできます。両OCRを含む配布ZIPを組み立てるには、公式のNDLOCR-Lite 2.0.0とWindows x64用のVisual Studio 2022ランタイムファイルが必要です。

```powershell
git clone --depth 1 --branch 2.0.0 https://github.com/ndl-lab/ndlocr-lite.git "$env:TEMP/ndlocr-lite-2.0.0"
python scripts/package_windows.py "$env:TEMP/ndlocr-lite-2.0.0" src-tauri/target/x86_64-pc-windows-msvc/release/pdf-page-search.exe
```

生成先はリポジトリルートの `PDFPageSearch-windows-x64.zip` です。

**Apple Silicon Mac**

```sh
rustup target add aarch64-apple-darwin
APPLE_SIGNING_IDENTITY=- npm run tauri -- build --bundles app --target aarch64-apple-darwin -- --locked
```

アプリは `src-tauri/target/aarch64-apple-darwin/release/bundle/macos/PDF Page Search.app` にできます。

配布ZIPの作成手順は `.github/workflows/desktop.yml` にあります。既定ブランチにワークフローが入ったあとは、Actions画面の **Run workflow** からも実行できます。

WindowsのActions検証では、配布ZIPを展開し、同梱の実行ファイルを起動して両OCR、原本ページへのジャンプ、表データのTXT書き出し・読み込みを確認します。Apple Silicon向けのActionsでは、検証用ビルドでサンプル検索とTXTの往復を確認します。
