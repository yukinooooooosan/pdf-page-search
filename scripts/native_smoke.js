(async () => {
  const invoke = (action, report) => window.__TAURI__.core.invoke("smoke_control", {action, report});
  const $ = selector => document.querySelector(selector);
  const pause = () => new Promise(resolve => setTimeout(resolve, 80));

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  async function waitFor(message, predicate, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const result = await predicate();
      if (result) return result;
      await pause();
    }
    throw new Error(`${message} (status: ${$("#status")?.textContent}; error: ${$("#file-error")?.textContent})`);
  }

  function assertResults() {
    $("#query").value = "許可更新年月日";
    $("#submit-search").click();
    for (const selector of ["#results button", "#page-list .sheet"]) {
      const pages = Array.from(document.querySelectorAll(selector), element => element.dataset.page);
      assert(pages.join(",") === "1,4,6", `${selector} returned ${pages}`);
    }
  }

  function checkActive(page) {
    return $(`#results button[data-page="${page}"][aria-current="true"]`) &&
      $(`#sheet-${page} canvas`)?.width;
  }

  async function clearCachedPages() {
    try {
      await new Promise((resolve, reject) => {
        const request = indexedDB.open("pdf-page-search", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction("pages", "readwrite");
          transaction.objectStore("pages").clear();
          transaction.oncomplete = () => { db.close(); resolve(); };
          transaction.onerror = () => { db.close(); reject(transaction.error); };
        };
      });
    } catch (error) {
      if (error.name !== "SecurityError") throw error;
    }
  }

  const completed = [];
  const diagnostics = [navigator.userAgent, location.origin];
  window.addEventListener("error", event => diagnostics.push("window error: " + event.message));
  window.addEventListener("unhandledrejection", event => diagnostics.push("unhandled: " + event.reason));
  for (const level of ["error", "warn"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      diagnostics.push(level + ": " + args.map(value => value?.message || String(value)).join(" "));
      original(...args);
    };
  }
  new MutationObserver(() => {
    const status = $("#status").textContent;
    if (diagnostics.at(-1) !== status) diagnostics.push(status);
  }).observe($("#status"), {childList: true});
  try {
    await waitFor("Desktop viewer did not start", () => document.documentElement.dataset.ready === "true");
    assert($("#file-error").hidden, $("#file-error").textContent);
    await clearCachedPages();
    const ipc = window.__TAURI__.core.invoke;
    const sample = await ipc("open_sample");
    const raw = await ipc("read_range", {id: sample.id, start: 0, end: 5});
    diagnostics.push("Native read_range: " + Object.prototype.toString.call(raw) +
      " " + String.fromCharCode(...new Uint8Array(raw)));
    await ipc("close_file", {id: sample.id});
    const OriginalWorker = window.Worker;
    let ocrWorkers = 0;
    window.Worker = class extends OriginalWorker {
      constructor(url, options) {
        diagnostics.push("Starting " + (options?.type || "classic") + " worker " + String(url).slice(0, 80));
        super(url, options);
        this.addEventListener("error", error => diagnostics.push("Worker error: " + error.message));
        this.addEventListener("messageerror", () => diagnostics.push("Worker messageerror"));
        if (options?.type !== "module") ocrWorkers++;
      }
    };

    $("#open-demo").click();
    await waitFor("Sample OCR did not complete", () => {
      const status = $("#status");
      if (status.classList.contains("error") && $("#pause-ocr").textContent === "解析を再開") throw new Error(status.textContent);
      if (!$("#file-error").hidden) throw new Error($("#file-error").textContent);
      return status.textContent === "6 / 6 ページ解析済み";
    }, 58000);
    assertResults();
    await waitFor("Page 1 did not render", () => checkActive(1));
    completed.push("Sample search returned only original pages 1, 4 and 6.");

    $('#results button[data-page="4"]').click();
    await waitFor("The result button did not jump to page 4", () => checkActive(4));
    const viewer = $("#viewer");
    assert(Math.abs($("#sheet-4").offsetTop - viewer.scrollTop) < 14, "Page 4 is not at the top of the viewer");
    viewer.scrollBy(0, $("#sheet-6").offsetTop - $("#sheet-4").offsetTop);
    await waitFor("Scrolling did not select and render page 6", () => checkActive(6));
    completed.push("Clicked the page 4 result and scrolled to page 6 with the selection following.");

    $("#save-txt").click();
    const text = await waitFor("TXT export was not written", () => invoke("exported"));
    assert(text.includes("=== PDF PAGE 4 (ocr) ==="), "Page 4 was missing from the OCR export");
    assert(ocrWorkers === 1, `The initial scan started ${ocrWorkers} OCR workers.`);
    completed.push("Exported actual UTF-8 TXT with an OCR record for page 4.");

    await clearCachedPages();
    await invoke("select-pair");
    $("#open-pdf").click();
    await waitFor("The PDF and TXT did not reload", () => $("#file-name").textContent === "sample.pdf" &&
      $("#status").textContent === "6 / 6 ページ解析済み");
    assertResults();
    assert(ocrWorkers === 1, "Reopening the matching TXT created another OCR worker.");
    completed.push("Reloaded the PDF and TXT from disk after clearing the cache without another OCR worker.");

    await invoke("drop-mismatch");
    await waitFor("A mismatched TXT did not show an error", () =>
      !$("#file-error").hidden && $("#file-error").textContent.includes("一致しません"));
    assert($("#file-name").textContent === "other.pdf", "The other PDF did not load.");
    completed.push("The native drop handler's file event displayed a fingerprint mismatch.");
    await invoke("finish", `PASS\n${completed.join("\n")}\n`);
  } catch (error) {
    await invoke("finish", `FAIL\n${completed.join("\n")}\n${String(error)}\n${error?.stack || ""}\n${diagnostics.slice(-50).join("\n")}\n`);
  }
})();
