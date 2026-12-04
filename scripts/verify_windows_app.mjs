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

  const bytes = await readFile(fixture);
  const jpegBegin = bytes.lastIndexOf(Buffer.from([255,216,255]));
  const jpegEnd = bytes.indexOf(Buffer.from([255,217]), jpegBegin) + 2;
  const jpg = bytes.subarray(jpegBegin, jpegEnd).toString("base64");
  const start = performance.now();
  const result = await evaluate(async source => {
    const binary = Uint8Array.from(atob(source), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([binary], {type:"image/jpeg"}));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    const png = await new Promise(resolve => canvas.toBlob(resolve));
    return window.__TAURI__.core.invoke("run_ndlocr", new Uint8Array(await png.arrayBuffer()));
  }, jpg);
  assert.match(result.text, /山口/);
  assert(result.tables.some(t => t.cells.some(c => c.text === "137")));
  const report = {runtime: "packaged Python", ms: Math.round(performance.now()-start), result};
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  webview?.close();
  child.kill();
  await Promise.race([new Promise(resolve => child.once("exit", resolve)), delay(2500)]);
  await rm(temporary, {recursive: true, force: true, maxRetries: 5, retryDelay: 150}).catch(console.warn);
}
