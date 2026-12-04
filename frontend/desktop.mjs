const {core: {invoke}, event: {listen}} = window.__TAURI__;
const chunkSize = 4 * 1024 * 1024;

async function readChunk(id, start, end) {
  const data = await invoke("read_range", {id, start, end});
  return data instanceof ArrayBuffer ? data : new Uint8Array(data).buffer;
}

class DesktopFile {
  constructor({id, name, size}) {
    this.id = id;
    this.name = name;
    this.size = size;
  }

  slice(start, end) {
    return {arrayBuffer: () => this.readRange(start, end)};
  }

  async readRange(start, end) {
    if (end - start <= chunkSize) return readChunk(this.id, start, end);
    // PDF.js can request a full image stream spanning several of our IPC chunks.
    const data = new Uint8Array(end - start);
    for (let offset = start; offset < end; offset += chunkSize) {
      const part = await readChunk(this.id, offset, Math.min(offset + chunkSize, end));
      data.set(new Uint8Array(part), offset - start);
    }
    return data.buffer;
  }

  async text() {
    const decoder = new TextDecoder();
    const parts = [];
    for (let start = 0; start < this.size; start += chunkSize) {
      const buffer = await this.slice(start, Math.min(start + chunkSize, this.size)).arrayBuffer();
      parts.push(decoder.decode(buffer, {stream: true}));
    }
    parts.push(decoder.decode());
    return parts.join("");
  }

  fingerprint() {
    return invoke("file_fingerprint", {id: this.id});
  }

  close() {
    void invoke("close_file", {id: this.id}).catch(console.error);
  }
}

function filesFrom(descriptions) {
  return descriptions.map(file => new DesktopFile(file));
}

export async function chooseFiles(textOnly) {
  return filesFrom(await invoke("choose_files", {textOnly}));
}

export async function openSample() {
  return new DesktopFile(await invoke("open_sample"));
}

export function saveText(name, text) {
  return invoke("save_text", {name, text});
}

export function ndlocrAvailable() {
  return invoke("ndlocr_available");
}

export function recognizeNdlocr(image) {
  return invoke("run_ndlocr", image);
}

export async function listenForDrop({overlay, drop, error}) {
  await Promise.all([
    listen("pdf-drop-overlay", event => overlay(event.payload)),
    listen("pdf-drop-files", event => drop(filesFrom(event.payload))),
    listen("pdf-drop-error", event => error(event.payload))
  ]);
}
