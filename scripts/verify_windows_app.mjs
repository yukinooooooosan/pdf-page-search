import assert from "node:assert/strict";
import {spawn, execFile} from "node:child_process";
import {mkdtemp, readFile, writeFile, copyFile, rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {promisify} from "node:util";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const text = "山口";
const quantity = "137";
const fileName = "手書き 表 OCR.pdf";
const openTitle = "PDFを選択（検索用TXTも同時に選択できます）";
const windowPath = resolve(process.argv[2]);
const reportPath = resolve(process.argv[3]);

async function until(check, description, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(120);
  }
  throw new Error(`Timed out: ${description}`);
}

async function localPort() {
  const server = createServer();
  const port = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, {once: true});
    socket.addEventListener("error", reject, {once: true});
  });
  let count = 0;
  const pending = new Map();
  const blocked = [];
  function send(method, params = {}) {
    const id = ++count;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timed out: ${method}`));
      }, 30_000);
      pending.set(id, {resolve, reject, timer});
      socket.send(JSON.stringify({id, method, params}));
    });
  }
  socket.addEventListener("message", ({data}) => {
    const event = JSON.parse(data);
    const request = pending.get(event.id);
    if (request) {
      pending.delete(event.id);
      clearTimeout(request.timer);
      if (event.error) request.reject(new Error(event.error.message));
      else request.resolve(event.result);
    } else if (event.method === "Runtime.consoleAPICalled" || event.method === "Runtime.exceptionThrown") {
      console.log("CDP", event.method, JSON.stringify(event.params).slice(0, 800));
    } else if (event.method === "Fetch.requestPaused") {
      const {requestId, request: paused} = event.params;
      const url = new URL(paused.url);
      if (["tauri.localhost", "ipc.localhost", "asset.localhost"].includes(url.hostname)) {
        void send("Fetch.continueRequest", {requestId}).catch(console.error);
      } else {
        blocked.push(url.origin);
        void send("Fetch.failRequest", {requestId, errorReason: "InternetDisconnected"}).catch(console.error);
      }
    }
  });
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Network.setBlockedURLs", {urls:["*://local-ocr.invalid/*"]});
  return {
    blocked,
    close: () => socket.close(),
    async evaluate(fn, ...args) {
      const expression = `(${fn})(...${JSON.stringify(args)})`;
      const value = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true});
      if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
      return value.result.value;
    }
  };
}

const temporary = await mkdtemp(join(tmpdir(), "pdf-page-search-win-check-"));
const fixture = join(temporary, fileName);
const exported = join(temporary, "解析結果.txt");
await copyFile(join(scriptDir, "fixtures", fileName), fixture);
const port = await localPort();
const system = process.env.SystemRoot ?? "C:\\Windows";
const child = spawn(windowPath, [], {
  cwd: temporary,
  env: {
    ...process.env,
    PATH: `${system}\\System32;${system}`,
    PYTHONHOME: join(temporary, "no-system-python"),
    PYTHONPATH: join(temporary, "no-system-python"),
    WEBVIEW2_USER_DATA_FOLDER: join(temporary, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 --disable-background-networking`,
  },
  stdio: "ignore",
});
let webview;

try {
  const debuggerUrl = await until(async () => {
    if (child.exitCode !== null) throw new Error(`Packaged executable exited: ${child.exitCode}`);
    try {
      const entries = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return entries.find(target => target.type === "page" && target.url.includes("tauri.localhost"))?.webSocketDebuggerUrl;
    } catch { return undefined; }
  }, "packaged PDFPageSearch.exe WebView2");
  webview = await connect(debuggerUrl);
  const evaluate = webview.evaluate;
  await until(() => evaluate(() => document.documentElement.dataset.ready === "true" &&
    !document.querySelector("#ocr-engine-controls").hidden), "app and bundled OCR availability");
  assert.equal(await evaluate(() => document.querySelector("#ocr-engine").value), "tesseract");

  console.log("IPC after debugger attach:", await evaluate(() => window.__TAURI__.core.invoke("ndlocr_available")));
  async function dialog(title, path) {
    try {
    return await run("powershell.exe", [
      "-NoProfile", "-File", join(scriptDir, "windows_dialog.ps1"),
      "-AppId", String(child.pid), "-Title", title, "-FileName", path,
    ], {timeout: 30_000, encoding: "utf8"});
    } catch (error) {
      console.log("After dialog failure", await evaluate(() => ({
        fileError: document.querySelector("#file-error").textContent,
        status: document.querySelector("#status").textContent,
        visibility: document.visibilityState,
        enabled: !document.querySelector("#open-pdf").disabled
      })));
      throw error;
    }
  }

  async function importWith(engine) {
    await evaluate(value => {
      const select = document.querySelector("#ocr-engine");
      select.value = value;
      select.dispatchEvent(new Event("change"));
      const status = document.querySelector("#status");
      const timing = {started: null, milliseconds: null};
      window.ocrTiming = timing;
      window.timingObserver?.disconnect();
      window.timingObserver = new MutationObserver(() => {
        if (status.textContent === "PDFを読み込み中…") timing.started = performance.now();
        if (timing.started !== null && status.textContent === "2 / 2 ページ解析済み") {
          timing.milliseconds = Math.round(performance.now() - timing.started);
          window.timingObserver.disconnect();
        }
      });
      window.timingObserver.observe(status, {childList: true});
      document.querySelector("#open-pdf").click();
    }, engine);
    await dialog(openTitle, fixture);
    const elapsed = await until(async () => {
      const state = await evaluate(() => ({
        milliseconds: window.ocrTiming.milliseconds,
        failure: document.querySelector("#status").classList.contains("error") &&
          document.querySelector("#pause-ocr").textContent === "解析を再開",
        message: document.querySelector("#status").textContent,
        fileError: document.querySelector("#file-error").textContent,
        issues: document.querySelector("#ocr-issue-list").textContent,
      }));
      if (state.fileError || state.failure) throw new Error(JSON.stringify(state));
      return state.milliseconds;
    }, `${engine}: two scanned pages`, 180_000);
    assert.equal(await evaluate(() => document.querySelector("#file-name").textContent), fileName);
    return elapsed;
  }

  const search = query => evaluate(value => {
    document.querySelector("#query").value = value;
    document.querySelector("#search-form").requestSubmit();
    return Array.from(document.querySelectorAll("#results button"), button => Number(button.dataset.page));
  }, query);

  async function jump(page) {
    await evaluate(number => document.querySelector(`#results button[data-page="${number}"]`).click(), page);
    await until(() => evaluate(number => {
      const id = `#sheet-${number}`;
      const sheet = document.querySelector(id);
      return document.querySelector("#file-detail").textContent === `PDF ${number} / 2ページ` &&
        sheet?.querySelector("canvas")?.width > 0 &&
        Math.abs(sheet.offsetTop - document.querySelector("#viewer").scrollTop) < 16;
    }, page), `original page ${page} was reached and rendered`);
  }

  async function measure(engine) {
    const milliseconds = await importWith(engine);
    const handwritingHits = await search(text);
    const tableValueHits = await search(quantity);
    console.log(JSON.stringify({engine, milliseconds, handwritingHits, tableValueHits}));
    let jumped = false;
    for (const query of [text, quantity, "保管", "点検記録"]) {
      if (!(await search(query)).includes(2)) continue;
      await jump(2);
      jumped = true;
      break;
    }
    assert(jumped, `${engine} must allow jumping to page 2`);
    return {milliseconds, handwritingHits, tableValueHits, jumped};
  }

  const tesseract = await measure("tesseract");
  assert(await evaluate(() => document.querySelector("#page-tables").hidden), "Tesseract has no table grid");
  const ndlocr = await measure("ndlocr");
  assert.deepEqual(ndlocr.handwritingHits, [2], "NDLOCR should find handwritten 山口");
  assert.deepEqual(ndlocr.tableValueHits, [2], "The quantity should find its original page");
  await search(quantity);
  await jump(2);
  await evaluate(() => document.querySelector("#page-tables summary").click());
  const visibleRows = await evaluate(() => Array.from(document.querySelectorAll("#page-table-list tr"),
    row => Array.from(row.cells, cell => cell.textContent.trim()).filter(Boolean)));
  await evaluate(() => document.querySelector("#save-txt").click());
  await dialog("検索用TXTを書き出す", exported);
  const output = await until(async () => {
    try { return await readFile(exported, "utf8"); } catch { return undefined; }
  }, "page text export");
  const [magic, metadata] = output.split("\n");
  assert.equal(magic, "PDF-PAGE-TEXT 1");
  const tables = JSON.parse(metadata).tables["2"];
  const table = tables.find(entry => entry.cells.some(cell => cell.text === quantity));
  const header = table.cells.find(cell => cell.row === 1 && cell.text === "数量");
  assert(header, "table quantity header");
  for (const [row, label, value] of [[2, "点検", "137"], [3, "清掃", "246"], [4, "整備", "358"]]) {
    const cell = table.cells.find(cell => cell.row === row && cell.text === value);
    assert(cell && cell.column === header.column && table.cells.some(cell => cell.row === row && cell.text === label),
      `quantity association for ${label}: ${JSON.stringify(table)}`);
  }
  assert(visibleRows.some(row => row.includes("137") && row.includes("点検")), "visible table shows row associations");
  assert.match(output, /=== PDF PAGE 2 \(ocr\) ===[\s\S]*137/);
  await evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("pdf-page-search", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction("pages", "readwrite");
      transaction.objectStore("pages").clear();
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => { db.close(); reject(transaction.error); };
    };
  }));
  await evaluate(() => setTimeout(() => location.reload(), 50));
  await until(() => evaluate(() => document.documentElement.dataset.ready === "true" &&
    !document.querySelector("#empty-state").hidden), "fresh viewer with no page cache");
  await evaluate(() => document.querySelector("#open-txt").click());
  await dialog("検索用TXTを選択", exported);
  await until(() => evaluate(() => document.querySelector("#status").textContent.includes("TXTを受け取りました")),
    "TXT queued to open with the matching PDF");
  await evaluate(() => {
    const status = document.querySelector("#status");
    window.analysisStages = [];
    new MutationObserver(() => window.analysisStages.push(status.textContent)).observe(status, {childList: true});
    document.querySelector("#open-pdf").click();
  });
  await dialog(openTitle, fixture);
  await until(() => evaluate(() => document.querySelector("#status").textContent === "2 / 2 ページ解析済み"),
    "matching PDF and exported TXT reloaded");
  assert.deepEqual(await search(quantity), [2]);
  await jump(2);
  assert.deepEqual(await evaluate(() => Array.from(document.querySelectorAll("#page-table-list tr"),
    row => Array.from(row.cells, cell => cell.textContent.trim()).filter(Boolean))), visibleRows);
  assert.deepEqual(await evaluate(() => window.analysisStages.filter(status => status.includes("ページ目を解析中"))), []);
  assert.deepEqual(webview.blocked, [], "OCR tried to reach an external HTTP(S) service");
  const report = {fixture: fileName, tesseract, ndlocr, table: {rows: table.rows, columns: table.columns,
    quantityColumn: header.column, visibleRows}, externalHttpRequests: webview.blocked, txtRoundTrip: true};
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
} finally {
  webview?.close();
  child.kill();
  await Promise.race([new Promise(resolve => child.once("exit", resolve)), delay(2500)]);
  await rm(temporary, {recursive: true, force: true, maxRetries: 5, retryDelay: 150}).catch(console.warn);
}
