export const header = "PDF-PAGE-TEXT 1";
const pageHeading = /^=== PDF PAGE ([1-9]\d*) \((text|ocr|empty|error)\) ===$/;

export function encodeText(document, records) {
  const tables = Object.fromEntries([...records].filter(([, record]) => record?.tables?.length)
    .map(([page, record]) => [page, record.tables]));
  const metadata = Object.keys(tables).length ? {...document, tables} : document;
  const lines = [header, JSON.stringify(metadata)];
  for (const [page, record] of records.entries()) {
    if (!record) continue;
    lines.push(`=== PDF PAGE ${page} (${record.kind}) ===`);
    const escaped = record.text.split("\n").map(line => (
      line.startsWith("\\") || line.startsWith("=== PDF PAGE ") ? "\\" + line : line
    ));
    lines.push(...escaped);
  }
  return lines.join("\n");
}

export function decodeText(text) {
  const [kind, meta, ...lines] = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  if (kind !== header) throw new Error("このアプリで書き出したTXTを選んでください。");
  const document = JSON.parse(meta || "{}");
  if (!Number.isSafeInteger(document.pages) || document.pages < 1 ||
      !/^sha256-blocks-v1:[a-f0-9]{64}$/.test(document.fingerprint)) {
    throw new Error("TXTのPDF情報が読み取れません。");
  }
  const records = new Map();
  let current;
  const finish = () => {
    if (current) records.set(current.page, {kind: current.kind, text: current.lines.join("\n")});
  };
  for (const line of lines) {
    const match = pageHeading.exec(line);
    if (match) {
      finish();
      const page = Number(match[1]);
      if (page > document.pages || records.has(page)) throw new Error("TXTのページ番号に誤りがあります。");
      current = {page, kind: match[2], lines: []};
    } else if (current) {
      current.lines.push(line.startsWith("\\") ? line.slice(1) : line);
    } else if (line.trim()) {
      throw new Error("TXTのページ区切りが見つかりません。");
    }
  }
  finish();
  // The original TXT reader ignores extra metadata and still sees the page text.
  if (document.tables !== undefined) {
    if (!document.tables || typeof document.tables !== "object" || Array.isArray(document.tables)) {
      throw new Error("TXTの表データを読み取れません。");
    }
    for (const [page, tables] of Object.entries(document.tables)) {
      const record = records.get(Number(page));
      if (!record || !Array.isArray(tables) || !tables.every(validTable)) {
        throw new Error("TXTの表データを読み取れません。");
      }
      record.tables = tables;
    }
  }
  return {document, records};
}

function validTable(table) {
  const within = (value, limit) => Number.isSafeInteger(value) && value > 0 && value <= limit;
  if (!table || !within(table.rows, 256) || !within(table.columns, 256) || !Array.isArray(table.cells) ||
      table.cells.length > table.rows * table.columns) return false;
  return table.cells.every(cell => cell && typeof cell.text === "string" &&
    within(cell.row, table.rows) && within(cell.column, table.columns) &&
    within(cell.rowSpan, table.rows - cell.row + 1) && within(cell.columnSpan, table.columns - cell.column + 1));
}

const cjkSpace = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu;

export function normalizeText(text) {
  return text.normalize("NFKC").replace(cjkSpace, "$1").replace(/\s+/g, " ").trim();
}

export function findResults(records, query) {
  const needle = normalizeText(query).toLowerCase();
  if (!needle) return [];
  const results = [];
  for (const [page, record] of records) {
    const display = record.normalized ?? normalizeText(record.text);
    const haystack = display.toLowerCase();
    const first = haystack.indexOf(needle);
    if (first < 0) continue;
    let count = 0;
    for (let offset = first; offset !== -1; offset = haystack.indexOf(needle, offset + needle.length)) count++;
    const end = first + needle.length;
    results.push({
      page, count,
      before: (first > 33 ? "…" : "") + display.slice(Math.max(0, first - 33), first),
      match: display.slice(first, end),
      after: display.slice(end, end + 40) + (display.length > end + 40 ? "…" : "")
    });
  }
  return results.sort((a, b) => a.page - b.page);
}

export async function fingerprint(file) {
  const partSize = 4 * 1024 * 1024;
  const header = new TextEncoder().encode(`pdf-page-search sha256-blocks-v1 ${file.size}\n`);
  const digests = new Uint8Array(header.length + Math.ceil(file.size / partSize) * 32);
  digests.set(header);
  for (let offset = 0, index = 0; offset < file.size; offset += partSize, index++) {
    const bytes = await file.slice(offset, offset + partSize).arrayBuffer();
    digests.set(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), header.length + index * 32);
  }
  const digest = await crypto.subtle.digest("SHA-256", digests);
  return "sha256-blocks-v1:" + Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
}

export function ocrWorkerPrelude({glue, wasm, models}) {
  return `
    const mappedModels = ${JSON.stringify(models)};
    const baseFetch = self.fetch.bind(self);
    self.fetch = (input, options) => baseFetch(mappedModels[String(input).split("/").at(-1)] || input, options);
    const nativeImport = self.importScripts.bind(self);
    self.importScripts = (...urls) => {
      for (const url of urls) {
        if (String(url).endsWith("/tesseract-core-lstm.js")) {
          nativeImport(${JSON.stringify(glue)});
          const coreFactory = self.TesseractCore;
          self.TesseractCore = async options => coreFactory({
            ...options, wasmBinary: await (await baseFetch(${JSON.stringify(wasm)})).arrayBuffer()
          });
        } else nativeImport(url);
      }
    };
  `;
}
