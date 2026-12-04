import * as pdfjs from "./vendor/pdf/pdf.min.mjs";
import * as core from "./core.mjs";
import {
  chooseFiles, listenForDrop, ndlocrAvailable, openSample, recognizeNdlocr, saveText
} from "./desktop.mjs";

async function bytes(name) {
  const response = await fetch(new URL(`./vendor/${name}`, import.meta.url));
  if (!response.ok) throw new Error(`アプリ内のリソースが見つかりません (${name})`);
  return new Uint8Array(await response.arrayBuffer());
}
async function assetURL(name, type) {
  return URL.createObjectURL(new Blob([await bytes(name)], {type}));
}
let pdfWorkerURL;
const assetGroup = {cMapUrl: "cmaps", standardFontDataUrl: "standard_fonts", wasmUrl: "wasm", iccUrl: "iccs"};
class PDFAssets {
  fetch({kind, filename}) {
    return bytes(`pdf/${assetGroup[kind]}/${filename}`);
  }
}

const $ = id => document.getElementById(id);
const ui = {
  viewer: $("viewer"), pages: $("page-list"), results: $("results"), history: $("history"),
  query: $("query"), submit: $("submit-search"), status: $("status"), count: $("results-count"),
  message: $("results-message"), name: $("file-name"), detail: $("file-detail"), empty: $("empty-state"),
  save: $("save-txt"), pause: $("pause-ocr"), engine: $("ocr-engine"), language: $("ocr-language"),
  all: $("all-pages"), matching: $("matching-pages"),
  zoomFit: $("zoom-fit"), zoomIn: $("zoom-in"), zoomOut: $("zoom-out")
};
let current;
let pendingPDFLoad = 0;
let pendingTXT;
let ocrScript;
let ocrWorkerURL;
let loadingPDF;
let composition = false;
let displayedTables;
const recordsToShow = ["text", "ocr", "empty"];

function notice(message, error = false) {
  ui.status.textContent = message;
  ui.status.classList.toggle("error", error);
}
function fileError(error) {
  const banner = $("file-error");
  banner.textContent = error ? errorText(error) : "";
  banner.hidden = !error;
}
function errorText(error) {
  return error?.message || String(error);
}
function addRecord(session, page, record) {
  if (!session.records.has(page)) session.resolved++;
  if (session.records.get(page)?.kind === "error") session.errors--;
  if (record.kind === "error") session.errors++;
  session.records.set(page, {...record, normalized: core.normalizeText(record.text)});
  const issues = [...(record.warnings ?? [])];
  if (record.kind === "error") issues.unshift(record.error ?? "前回の解析で失敗しました。");
  const changed = issues.length || session.issues.delete(page);
  if (issues.length) session.issues.set(page, issues);
  if (current === session && changed) showIssues(session);
  if (current === session && page === session.active) showTables(record.tables);
}

function showIssues(session) {
  const list = $("ocr-issue-list");
  const fragment = document.createDocumentFragment();
  for (const [page, issues] of session?.issues ?? []) {
    for (const reason of issues) {
      const item = document.createElement("li");
      item.textContent = `${page}ページ目 · ${reason}`;
      fragment.append(item);
    }
  }
  list.replaceChildren(fragment);
  $("ocr-issues").hidden = !list.childElementCount;
}

function showTables(tables) {
  if (displayedTables === tables) return;
  displayedTables = tables;
  $("page-tables").hidden = !tables?.length;
  $("page-tables-summary").textContent = `認識した表（${tables?.length ?? 0}件）`;
  const elements = (tables ?? []).map((table, index) => {
    const element = document.createElement("table");
    element.createCaption().textContent = `表 ${index + 1}`;
    const body = element.createTBody();
    const rows = Array.from({length: table.rows}, () => body.insertRow());
    for (const cell of [...table.cells].sort((a, b) => a.row - b.row || a.column - b.column)) {
      const td = rows[cell.row - 1].insertCell();
      td.rowSpan = cell.rowSpan;
      td.colSpan = cell.columnSpan;
      td.textContent = cell.text;
    }
    return element;
  });
  $("page-table-list").replaceChildren(...elements);
}

function recognitionKey(session) {
  return session.engine === "ndlocr" ? "ndlocr-lite-2.0.0" : session.language;
}

function openCache() {
  return new Promise(resolve => {
    try {
      const request = indexedDB.open("pdf-page-search", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("pages");
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
}
const cache = openCache();
async function loadCachedPages(session) {
  const db = await cache;
  if (!db) return [];
  return new Promise(resolve => {
    const data = [];
    try {
      const transaction = db.transaction("pages", "readonly");
      const key = [session.fingerprint, recognitionKey(session)];
      const cursor = transaction.objectStore("pages").openCursor(
        IDBKeyRange.bound([...key, 1], [...key, session.pdf.numPages])
      );
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (item) {
          data.push([item.key[2], item.value]);
          item.continue();
        }
      };
      transaction.oncomplete = () => resolve(data);
      transaction.onerror = transaction.onabort = () => resolve([]);
    } catch { resolve([]); }
  });
}
async function savePage(session, page, record) {
  if (!session.fingerprint || record.kind === "error") return;
  const key = [session.fingerprint, recognitionKey(session), page];
  const db = await cache;
  if (!db) return;
  try {
    const transaction = db.transaction("pages", "readwrite");
    transaction.objectStore("pages").put(record, key);
  } catch { /* TXT export remains available when browser storage is disabled. */ }
}
function historyKey(session) { return `pdf-page-search-history:${session.fingerprint}`; }
function loadHistory(session) {
  try {
    const values = JSON.parse(localStorage.getItem(historyKey(session)) || "[]");
    return Array.isArray(values) ? values.filter(value => typeof value === "string").slice(0, 18) : [];
  } catch { return []; }
}
function remember(session, query) {
  session.history = [query, ...session.history.filter(previous => previous !== query)].slice(0, 18);
  try {
    if (session.fingerprint) localStorage.setItem(historyKey(session), JSON.stringify(session.history));
  } catch { /* The history remains available for this session. */ }
}
function showHistory(session) {
  ui.history.replaceChildren(...session.history.map(query => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = query;
    button.setAttribute("aria-current", String(query === session.query));
    button.addEventListener("click", () => search(query));
    item.append(button);
    return item;
  }));
}
function updateProgress(session) {
  if (current !== session) return;
  const searchable = session.resolved - session.errors;
  const notes = [`${searchable.toLocaleString()} / ${session.pdf.numPages.toLocaleString()} ページ解析済み`];
  if (session.errors) notes.push(`失敗 ${session.errors}ページ`);
  if (session.running && session.stage) notes.push(session.stage);
  if (!session.running && session.pauseRequested) notes.push("中断中");
  notice(notes.join(" · "), session.errors > 0);
  ui.save.disabled = searchable === 0 || !session.fingerprint;
  ui.pause.disabled = session.preparing || (session.running && session.pauseRequested) ||
    (!session.running && searchable === session.pdf.numPages);
  ui.pause.textContent = session.running ? (session.pauseRequested ? "中断待ち" : "解析を中断") : "解析を再開";
  updateOCRControls();
}
function updateOCRControls() {
  ui.language.disabled = ui.engine.value === "ndlocr" || Boolean(current?.running || current?.preparing);
}

function showDocument(session) {
  ui.empty.hidden = true;
  ui.name.textContent = session.file.name;
  ui.name.title = session.file.name;
  for (const element of [ui.submit, ui.zoomFit, ui.zoomIn, ui.zoomOut]) element.disabled = false;
  ui.query.value = "";
  showHistory(session);
  showResults(session, true);
  updateProgress(session);
}

class FileRanges extends pdfjs.PDFDataRangeTransport {
  constructor(file) {
    super(file.size, null, true, file.name);
    this.file = file;
    this.closed = false;
  }
  requestDataRange(begin, end) {
    this.file.slice(begin, end).arrayBuffer().then(chunk => {
      if (!this.closed) this.onDataRange(begin, new Uint8Array(chunk));
    }, error => {
      if (!this.closed) this.onReadError(error);
    });
  }
  abort() { this.closed = true; }
}
async function loadPDF(file, textFile) {
  const loadID = ++pendingPDFLoad;
  const engine = ui.engine.value;
  const selectedTXT = textFile ?? pendingTXT;
  if (textFile && pendingTXT) pendingTXT.close();
  pendingTXT = undefined;
  if (loadingPDF) void loadingPDF();
  if (current) {
    const old = current;
    old.closed = true;
    old.pauseRequested = true;
    clearTimeout(old.resultTimer);
    resetRendering();
    current = null;
    void old.dispose();
  }
  for (const element of [ui.submit, ui.save, ui.pause, ui.zoomFit, ui.zoomIn, ui.zoomOut]) element.disabled = true;
  showPageView();
  showIssues();
  showTables();
  ui.results.replaceChildren();
  ui.history.replaceChildren();
  ui.count.textContent = "";
  ui.detail.textContent = "";
  ui.name.textContent = file.name;
  ui.empty.hidden = true;
  notice("PDFを読み込み中…");
  let session, port, worker, task, disposal, readError;
  const dispose = () => disposal ??= (async () => {
    await task?.destroy().catch(() => {});
    worker?.destroy();
    port?.terminate();
    file.close();
  })();
  try {
    pdfWorkerURL ??= await assetURL("pdf/pdf.worker.min.mjs", "text/javascript");
    if (loadID !== pendingPDFLoad) throw new Error("PDFを切り替えました。");
    loadingPDF = dispose;
    port = new Worker(pdfWorkerURL, {type: "module"});
    worker = pdfjs.PDFWorker.create({port});
    const range = new FileRanges(file);
    range.onReadError = error => {
      readError = error;
      if (current && current === session) fileError(error);
      void dispose();
    };
    task = pdfjs.getDocument({
      range, worker, disableStream: true, disableAutoFetch: true,
      rangeChunkSize: 256 * 1024, isEvalSupported: false, useWorkerFetch: false,
      BinaryDataFactory: PDFAssets, cMapPacked: true,
      cMapUrl: "cmaps/", standardFontDataUrl: "standard_fonts/", wasmUrl: "wasm/", iccUrl: "iccs/"
    });
    const pdf = await task.promise;
    if (loadID !== pendingPDFLoad) throw new Error("PDFを切り替えました。");
    const firstPage = await pdf.getPage(1);
    if (loadID !== pendingPDFLoad) throw new Error("PDFを切り替えました。");
    const firstViewport = firstPage.getViewport({scale: 1});
    session = {
      file, pdf, dispose, aspect: firstViewport.width / firstViewport.height, aspects: new Map(),
      records: new Map(), issues: new Map(), engine, resolved: 0, errors: 0, history: [], query: "", matches: [], showMatchesOnly: false,
      zoom: 1, active: 1, preparing: true, viewerWidth: ui.viewer.clientWidth, language: ui.language.value
    };
    loadingPDF = undefined;
    current = session;
    showDocument(session);
    let importError;
    try {
      session.fingerprint = await file.fingerprint();
      if (current !== session) return;
      session.history = [...new Set([...session.history, ...loadHistory(session)])].slice(0, 18);
      showHistory(session);
      for (const [page, record] of await loadCachedPages(session)) addRecord(session, page, record);
      if (selectedTXT && current === session) await applyTXT(session, selectedTXT);
    } catch (error) {
      importError = error;
    }
    if (current !== session) return;
    session.preparing = false;
    showResults(session);
    updateProgress(session);
    if (importError) fileError(importError);
    if (!selectedTXT && !importError) void analyse(session);
  } catch (error) {
    await dispose();
    if (loadID === pendingPDFLoad) {
      if (current === session) current = null;
      ui.empty.hidden = false;
      notice("PDFを開けませんでした。", true);
      fileError(readError || error);
    }
  } finally {
    if (loadingPDF === dispose) loadingPDF = undefined;
    selectedTXT?.close();
  }
}

async function applyTXT(session, file) {
  const imported = core.decodeText(await file.text());
  if (imported.document.fingerprint !== session.fingerprint || imported.document.pages !== session.pdf.numPages) {
    throw new Error("このTXTは現在のPDFと一致しません。対応するPDFとTXTを選び直してください。");
  }
  if (current !== session) return;
  for (const [page, record] of imported.records) {
    if (record.kind !== "error" || !session.records.has(page)) addRecord(session, page, record);
  }
  showResults(session);
  updateProgress(session);
}
async function acceptFiles(files) {
  if (!files.length) return;
  fileError();
  const pdf = files.find(file => /\.pdf$/i.test(file.name));
  const text = files.find(file => /\.txt$/i.test(file.name));
  if (files.length !== Number(Boolean(pdf)) + Number(Boolean(text))) {
    for (const file of files) file.close();
    fileError("PDFと、このアプリが書き出したTXTを各1ファイルまで開けます。");
    return;
  }
  if (pdf) {
    await loadPDF(pdf, text);
  } else if (!current || current.preparing) {
    if (current?.preparing || loadingPDF) {
      text.close();
      fileError("PDFの読み込みが終わってからTXTを開いてください。");
    } else {
      pendingTXT?.close();
      pendingTXT = text;
      notice("TXTを受け取りました。対応するPDFを開いてください。");
    }
  } else {
    const session = current;
    try { await applyTXT(session, text); }
    catch (error) { if (current === session) fileError(error); }
    finally { text.close(); }
  }
}

async function getOCR(language) {
  if (!ocrScript) {
    ocrScript = assetURL("ocr/tesseract.min.js", "text/javascript").then(src => new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error("OCRの読み込みに失敗しました。"));
      document.head.append(script);
    })).catch(error => { ocrScript = undefined; throw error; });
  }
  await ocrScript;
  if (!ocrWorkerURL) {
    ocrWorkerURL = Promise.all([
      assetURL("ocr/tesseract-core-lstm.js", "text/javascript"),
      assetURL("ocr/tesseract-core-lstm.wasm", "application/wasm"),
      assetURL("ocr/eng.traineddata.gz", "application/octet-stream"),
      assetURL("ocr/jpn.traineddata.gz", "application/octet-stream"),
      bytes("ocr/worker.min.js")
    ]).then(([glue, wasm, eng, jpn, worker]) => {
      const prelude = core.ocrWorkerPrelude({glue, wasm, models: {
        "eng.traineddata.gz": eng, "jpn.traineddata.gz": jpn
      }});
      return URL.createObjectURL(new Blob([prelude, worker], {type: "text/javascript"}));
    }).catch(error => { ocrWorkerURL = undefined; throw error; });
  }
  const workerPath = await ocrWorkerURL;
  let timer;
  let ready;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("OCRの初期化がタイムアウトしました。")), 45_000);
      ready = Tesseract.createWorker(language, 1, {
        corePath: "https://local-ocr.invalid/tesseract-core-lstm.js",
        langPath: "https://local-ocr.invalid",
        workerPath, workerBlobURL: false, cacheMethod: "none",
        errorHandler: error => {
          console.error("OCR:", error);
          reject(new Error(errorText(error)));
        }
      });
      ready.then(resolve, reject);
    });
  } catch (error) {
    ready?.then(worker => worker.terminate(), () => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function extractText(page) {
  // WKWebView supports stream readers, but not PDF.js's async stream iteration.
  const reader = page.streamTextContent().getReader();
  let text = "";
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      for (const item of value.items) {
        if (!("str" in item)) continue;
        text += item.str;
        if (item.hasEOL) text += "\n";
      }
    }
  } finally {
    reader.releaseLock();
  }
  return text.trim();
}
async function recognizePage(session, page, worker) {
  const base = page.getViewport({scale: 1});
  const scale = Math.min(3, Math.sqrt(7_000_000 / (base.width * base.height)));
  const viewport = page.getViewport({scale});
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  try {
    await page.render({canvas, viewport}).promise;
    if (session.closed) return {text: ""};
    if (session.engine === "ndlocr") {
      const image = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
      if (!image) throw new Error("ページをPNG画像に変換できませんでした。");
      return recognizeNdlocr(new Uint8Array(await image.arrayBuffer()));
    }
    const result = await worker.recognize(canvas);
    return {text: result.data.text.trim()};
  } finally {
    canvas.width = canvas.height = 0;
  }
}
function ndlocrText(raw, result) {
  const existing = core.normalizeText(raw);
  const lines = result.text.split("\n").filter(line => {
    const normalized = core.normalizeText(line);
    return normalized && !existing.includes(normalized);
  });
  const initial = [raw, ...lines].filter(Boolean);
  const recognized = core.normalizeText(initial.join("\n"));
  const cellTexts = new Set(result.tables.flatMap(table => table.cells.map(cell => cell.text)));
  for (const text of cellTexts) {
    const normalized = core.normalizeText(text);
    if (normalized && !recognized.includes(normalized)) initial.push(text);
  }
  return initial.join("\n");
}

async function analyse(session) {
  if (session.running || session.preparing || session.closed) return;
  if (session.engine === "tesseract" && ui.engine.value === "tesseract" && session.language !== ui.language.value) {
    session.language = ui.language.value;
    const preserved = [...session.records].filter(([, record]) => record.kind === "text");
    session.records.clear();
    session.issues.clear();
    showIssues(session);
    session.resolved = session.errors = 0;
    for (const [page, record] of preserved) addRecord(session, page, record);
    showResults(session);
  }
  session.running = true;
  session.pauseRequested = false;
  let worker;
  let workerFailure;
  updateProgress(session);
  try {
    for (let n = 1; n <= session.pdf.numPages && !session.closed && !session.pauseRequested; n++) {
      const old = session.records.get(n);
      if (old && recordsToShow.includes(old.kind)) continue;
      let record;
      let raw = "";
      try {
        session.stage = `${n}ページ目を解析中`;
        updateProgress(session);
        const page = await session.pdf.getPage(n);
        raw = await extractText(page);
        if (session.engine === "ndlocr") {
          const result = await recognizePage(session, page);
          if (session.closed) break;
          const text = ndlocrText(raw, result);
          record = {kind: text ? "ocr" : "empty", text, tables: result.tables, warnings: result.warnings};
        } else if (raw) {
          record = {kind: "text", text: raw};
        } else {
          if (workerFailure) throw workerFailure;
          try { worker ??= await getOCR(session.language); }
          catch (error) { workerFailure = error; throw error; }
          const {text} = await recognizePage(session, page, worker);
          record = {kind: text ? "ocr" : "empty", text};
        }
      } catch (error) {
        record = {kind: "error", text: raw, error: errorText(error)};
        console.error(`Page ${n}:`, error);
      }
      if (session.closed) break;
      const stored = session.records.get(n);
      if (!stored || stored.kind === "error") {
        addRecord(session, n, record);
        void savePage(session, n, record);
      }
      if (session.query) queueResults(session);
      if (n % 12 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
  } finally {
    if (worker) await worker.terminate().catch(() => {});
    session.running = false;
    session.stage = "";
    if (current === session) {
      updateProgress(session);
      showResults(session);
      if (workerFailure) notice(`OCRを開始できませんでした。 ${errorText(workerFailure)}`, true);
    }
  }
}

function queueResults(session) {
  if (!session.resultTimer) session.resultTimer = setTimeout(() => {
    session.resultTimer = undefined;
    if (current === session) showResults(session);
  }, 180);
}
function search(value) {
  if (!current || composition) return;
  const query = value.trim();
  current.query = query;
  current.showMatchesOnly = Boolean(query);
  ui.query.value = query;
  if (query) remember(current, query);
  showHistory(current);
  showResults(current, true);
  if (current.matches.length) jump(current.matches[0].page);
}
function showResults(session, rebuild = false) {
  const results = session.query ? core.findResults(session.records, session.query) : [];
  session.matches = results;
  ui.count.textContent = session.query ? `該当 ${results.length.toLocaleString()} ページ` : "";
  ui.message.hidden = results.length > 0;
  ui.message.textContent = !session.query
    ? "検索すると、該当ページがここに並びます。"
    : session.resolved < session.pdf.numPages || session.errors
      ? "解析済みのページに一致はありません。"
      : "一致する文字列はありません。";
  if (session.query || rebuild) {
    const fragment = document.createDocumentFragment();
    for (const result of results) {
      const item = document.createElement("li");
      item.className = "result-row";
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.page = result.page;
      button.setAttribute("aria-current", String(result.page === session.active));
      const title = document.createElement("span");
      title.className = "result-title";
      const page = document.createElement("strong");
      page.textContent = `${result.page}ページ`;
      const count = document.createElement("small");
      count.textContent = `${result.count}件`;
      title.append(page, count);
      const snippet = document.createElement("span");
      snippet.className = "snippet";
      const mark = document.createElement("mark");
      mark.textContent = result.match;
      snippet.append(result.before, mark, result.after);
      button.append(title, snippet);
      button.addEventListener("click", () => jump(result.page));
      item.append(button);
      fragment.append(item);
    }
    ui.results.replaceChildren(fragment);
  }
  showPageView(session);
}

function showPageView(session) {
  const filtered = Boolean(session?.showMatchesOnly);
  ui.all.disabled = !session;
  ui.matching.disabled = !session?.query;
  ui.all.setAttribute("aria-pressed", String(!filtered));
  ui.matching.setAttribute("aria-pressed", String(filtered));
  if (!session) return;
  const ids = filtered ? session.matches.map(result => result.page)
    : Array.from({length: session.pdf.numPages}, (_, i) => i + 1);
  setPages(session, ids, filtered);
}

function setPageView(filtered) {
  if (!current || current.showMatchesOnly === filtered) return;
  current.showMatchesOnly = filtered;
  showPageView(current);
}

const rendered = new Map();
const nearPages = new Set();
let pageIDs = [];
let pageMode = false;
let rendering = false;
let lastScrollFrame = 0;
const pageObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const sheet = entry.target;
    if (entry.isIntersecting && sheet.isConnected) {
      nearPages.add(sheet);
    } else {
      nearPages.delete(sheet);
      clearCanvas(sheet);
    }
  }
  updateActive();
  void renderNext();
}, {root: ui.viewer, rootMargin: "140px 0px"});

function clearCanvas(sheet) {
  const view = rendered.get(sheet);
  if (!view) return;
  rendered.delete(sheet);
  view.task?.cancel();
  if (view.canvas) view.canvas.width = view.canvas.height = 0;
  sheet.lastElementChild.replaceChildren();
}
function resetRendering() {
  pageObserver.disconnect();
  for (const sheet of rendered.keys()) clearCanvas(sheet);
  nearPages.clear();
  pageIDs = [];
  ui.pages.replaceChildren();
}
function setPages(session, ids, filtered) {
  if (pageMode === filtered && ids.length === pageIDs.length && ids.every((id, index) => id === pageIDs[index])) {
    updateActive();
    return;
  }
  const anchorPage = session.active ?? session.lastViewedPage ?? 1;
  const anchor = document.getElementById(`sheet-${anchorPage}`);
  const offset = anchor ? anchor.offsetTop - ui.viewer.scrollTop : 8;
  resetRendering();
  pageIDs = ids;
  pageMode = filtered;
  const fragment = document.createDocumentFragment();
  for (const [index, id] of ids.entries()) {
    const sheet = document.createElement("article");
    sheet.className = "sheet";
    sheet.id = `sheet-${id}`;
    sheet.dataset.page = id;
    sheet.style.setProperty("--aspect", session.aspects.get(id) ?? session.aspect);
    const figure = document.createElement("figure");
    const caption = document.createElement("figcaption");
    caption.textContent = `PDF ${id}ページ目${filtered ? ` · 検索結果 ${index + 1}/${ids.length}` : ""}`;
    const paper = document.createElement("div");
    paper.className = "page-paper";
    figure.append(caption);
    sheet.append(figure, paper);
    fragment.append(sheet);
  }
  ui.pages.append(fragment);
  resizePaper();
  for (const sheet of ui.pages.children) pageObserver.observe(sheet);
  const nextAnchor = document.getElementById(`sheet-${anchorPage}`);
  if (nextAnchor) {
    ui.viewer.scrollTop = Math.max(0, nextAnchor.offsetTop - offset);
  } else if (ids.length) {
    // Use the preceding hit when the nearest pages are equally far away.
    const nearest = ids.reduce((closest, id) => (
      Math.abs(id - anchorPage) < Math.abs(closest - anchorPage) ? id : closest
    ));
    jump(nearest);
  }
  updateActive();
}
function resizePaper() {
  if (!current) return;
  const width = Math.max(140, ui.viewer.clientWidth - 30) * current.zoom;
  ui.pages.style.setProperty("--paper-width", `${Math.floor(width)}px`);
  updateTrailingSpace();
}
function updateTrailingSpace() {
  const last = ui.pages.lastElementChild;
  if (last) {
    const space = Math.max(26, ui.viewer.clientHeight - last.offsetHeight - 8);
    ui.pages.style.setProperty("--trailing-space", `${space}px`);
  }
}
function jump(number) {
  const sheet = document.getElementById(`sheet-${number}`);
  if (!sheet || !current) return;
  ui.viewer.scrollTop = Math.max(0, sheet.offsetTop - 8);
  setActive(current, number);
}
function setActive(session, number) {
  session.active = number;
  showTables(session.records.get(number)?.tables);
  if (number !== undefined) session.lastViewedPage = number;
  const old = ui.results.querySelector('button[aria-current="true"]');
  if (old && Number(old.dataset.page) !== number) old.setAttribute("aria-current", "false");
  const match = ui.results.querySelector(`button[data-page="${number}"]`);
  if (match) {
    match.setAttribute("aria-current", "true");
    const area = $("result-scroll");
    const row = match.getBoundingClientRect();
    const container = area.getBoundingClientRect();
    if (row.top < container.top) area.scrollTop += row.top - container.top;
    else if (row.bottom > container.bottom) area.scrollTop += row.bottom - container.bottom;
  }
  ui.detail.textContent = number ? `PDF ${number} / ${session.pdf.numPages}ページ` : `全 ${session.pdf.numPages}ページ`;
}
function updateActive() {
  if (!current || !pageIDs.length) {
    if (current) setActive(current, undefined);
    return;
  }
  const cursor = ui.viewer.scrollTop + Math.min(ui.viewer.clientHeight * .22, 105);
  const sheets = ui.pages.children;
  let first = 0;
  let last = sheets.length - 1;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    const sheet = sheets[middle];
    if (sheet.offsetTop + sheet.offsetHeight <= cursor) first = middle + 1;
    else last = middle;
  }
  setActive(current, pageIDs[first]);
}
async function renderNext() {
  if (rendering || !current) return;
  const visibleTop = ui.viewer.scrollTop;
  const visibleBottom = visibleTop + ui.viewer.clientHeight;
  const priority = sheet => sheet.offsetTop >= visibleBottom
    ? sheet.offsetTop - visibleBottom + 1 : Math.max(0, visibleTop - sheet.offsetTop - sheet.offsetHeight);
  const sheet = [...nearPages].filter(candidate => !rendered.has(candidate) && candidate.isConnected)
    .sort((a, b) => priority(a) - priority(b))[0];
  if (!sheet) return;
  const session = current;
  const view = {};
  rendered.set(sheet, view);
  rendering = true;
  try {
    const page = await session.pdf.getPage(Number(sheet.dataset.page));
    if (rendered.get(sheet) !== view || current !== session) return;
    const base = page.getViewport({scale: 1});
    const aspect = base.width / base.height;
    session.aspects.set(Number(sheet.dataset.page), aspect);
    sheet.style.setProperty("--aspect", aspect);
    if (sheet === ui.pages.lastElementChild) updateTrailingSpace();
    const cssScale = sheet.clientWidth / base.width;
    const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(8_000_000 / (base.width * base.height * cssScale ** 2)));
    const viewport = page.getViewport({scale: cssScale * ratio});
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    view.canvas = canvas;
    view.task = page.render({canvas, viewport});
    await view.task.promise;
    view.task = null;
    if (rendered.get(sheet) === view) {
      sheet.lastElementChild.replaceChildren(canvas);
      updateActive();
    }
  } catch (error) {
    if (rendered.get(sheet) === view && error.name !== "RenderingCancelledException") {
      const warning = document.createElement("span");
      warning.className = "page-error";
      warning.textContent = "このページを表示できませんでした。";
      sheet.lastElementChild.replaceChildren(warning);
      console.error(error);
    }
  } finally {
    rendering = false;
    void renderNext();
  }
}
function zoom(value) {
  if (!current) return;
  const session = current;
  session.zoom = Math.max(.45, Math.min(2.5, value));
  ui.zoomFit.textContent = session.zoom === 1 ? "幅に合わせる" : `${Math.round(session.zoom * 100)}%`;
  const anchor = session.active;
  for (const sheet of rendered.keys()) clearCanvas(sheet);
  resizePaper();
  if (anchor) jump(anchor);
  void renderNext();
}

ui.viewer.addEventListener("scroll", () => {
  if (lastScrollFrame) return;
  lastScrollFrame = requestAnimationFrame(() => { lastScrollFrame = 0; updateActive(); });
}, {passive: true});
let resizeTimer;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!current) return;
    const width = ui.viewer.clientWidth;
    if (width === current.viewerWidth) return;
    current.viewerWidth = width;
    zoom(current.zoom);
  }, 100);
}).observe(ui.viewer);

const webViewFilePicker = location.hostname === "tauri.localhost" && Boolean(globalThis.crypto?.subtle);
for (const input of [$("pdf-files"), $("txt-file")]) {
  input.onchange = () => {
    const files = Array.from(input.files, file => ({
      name: file.name, size: file.size,
      slice: (start, end) => file.slice(start, end),
      text: () => file.text(), fingerprint: () => core.fingerprint(file), close() {}
    }));
    input.value = "";
    void acceptFiles(files).catch(fileError);
  };
}
function openFromDialog(textOnly) {
  if (webViewFilePicker) {
    $(textOnly ? "txt-file" : "pdf-files").click();
  } else {
    void chooseFiles(textOnly).then(acceptFiles).catch(fileError);
  }
}
$("open-pdf").onclick = $("empty-open").onclick = () => openFromDialog(false);
$("open-txt").onclick = () => openFromDialog(true);
$("open-demo").onclick = async () => {
  try { await acceptFiles([await openSample()]); }
  catch (error) { fileError(error); }
};
ui.query.addEventListener("compositionstart", () => { composition = true; });
ui.query.addEventListener("compositionend", () => { composition = false; });
ui.query.addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.isComposing || composition || event.keyCode === 229)) event.preventDefault();
});
$("search-form").onsubmit = event => { event.preventDefault(); search(ui.query.value); };
ui.query.addEventListener("input", () => {
  if (!ui.query.value && current?.query) search("");
});
ui.all.onclick = () => setPageView(false);
ui.matching.onclick = () => setPageView(true);
ui.zoomFit.onclick = () => zoom(1);
ui.zoomIn.onclick = () => current && zoom(current.zoom + .2);
ui.zoomOut.onclick = () => current && zoom(current.zoom - .2);
ui.engine.onchange = updateOCRControls;
ui.pause.onclick = () => {
  if (!current) return;
  if (current.running) {
    current.pauseRequested = true;
    updateProgress(current);
  } else void analyse(current);
};
export function currentPageText() {
  const session = current;
  if (!session?.fingerprint) return;
  const sorted = new Map([...session.records].sort((a, b) => a[0] - b[0]));
  const text = core.encodeText({
    name: session.file.name, pages: session.pdf.numPages, fingerprint: session.fingerprint
  }, sorted);
  return {name: `${session.file.name.replace(/\.pdf$/i, "")}.pages.txt`, text};
}
ui.save.onclick = async () => {
  const output = currentPageText();
  if (!output) { fileError("PDFとTXTを照合する準備が終わっていません。"); return; }
  const session = current;
  try {
    await saveText(output.name, output.text);
  } catch (error) {
    if (current === session) fileError(error);
  }
};
await listenForDrop({
  overlay: visible => { $("drop-overlay").hidden = !visible; },
  drop: files => { void acceptFiles(files).catch(fileError); },
  error: fileError
}).catch(fileError);
if (await ndlocrAvailable().catch(() => false)) $("ocr-engine-controls").hidden = false;
document.documentElement.dataset.ready = "true";
