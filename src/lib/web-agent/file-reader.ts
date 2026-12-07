/**
 * Browser-side attachment reader (Standard §9). Reads Excel / CSV / Word /
 * PDF / PowerPoint / text IN THE BROWSER with lazily loaded libraries (only
 * when a file of that kind is attached) and returns its TEXT; images become
 * small JPEG data URLs. The server never receives a file's binary.
 * Model: AILA `src/public/js/aila-files.js`.
 */
import { kindForFileName, type FileKind } from "./files-core";

type Win = Window & {
  XLSX?: { read: (d: ArrayBuffer, o: Record<string, unknown>) => { SheetNames: string[]; Sheets: Record<string, unknown> }; utils: { sheet_to_csv: (s: unknown) => string } };
  mammoth?: { extractRawText: (o: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }> };
  pdfjsLib?: {
    GlobalWorkerOptions: { workerSrc: string };
    getDocument: (o: { data: ArrayBuffer }) => { promise: Promise<{ numPages: number; getPage: (n: number) => Promise<{ getTextContent: () => Promise<{ items: Array<{ str?: string }> }> }> }> };
  };
  JSZip?: { loadAsync: (d: ArrayBuffer) => Promise<{ files: Record<string, { async: (t: "string") => Promise<string> }> }> };
};

const LIBS = {
  xlsx: { url: "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js", ok: (w: Win) => !!w.XLSX },
  mammoth: { url: "https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js", ok: (w: Win) => !!w.mammoth },
  pdf: { url: "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js", ok: (w: Win) => !!w.pdfjsLib },
  zip: { url: "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js", ok: (w: Win) => !!w.JSZip },
} as const;
const PDF_WORKER = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const RAW_TEXT_MAX = 600_000;

function loadLib(name: keyof typeof LIBS): Promise<Win> {
  const w = window as Win;
  const lib = LIBS[name];
  if (lib.ok(w)) return Promise.resolve(w);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = lib.url;
    s.async = true;
    s.onload = () => (lib.ok(w) ? resolve(w) : reject(new Error(`Could not load the ${name} reader.`)));
    s.onerror = () => reject(new Error(`Could not load the ${name} reader (check your connection).`));
    document.head.appendChild(s);
  });
}

export type ReadResult =
  | { type: "file"; name: string; kind: FileKind; text: string }
  | { type: "image"; name: string; dataUrl: string };

async function readImage(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error("Could not read that image."));
      i.src = url;
    });
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * scale);
    c.height = Math.round(img.height * scale);
    c.getContext("2d")?.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.85);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Read one attached file. Throws an Error with a plain message on refusal. */
export async function readAttachment(file: File): Promise<ReadResult> {
  const kind = kindForFileName(file.name);
  if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is larger than 25 MB.`);
  if (kind === "legacy") throw new Error(`${file.name}: please save it as .docx / .pptx and attach again.`);
  if (!kind) throw new Error(`${file.name}: I can read Excel, CSV, Word, PDF, PowerPoint, text and images.`);
  if (kind === "image") return { type: "image", name: file.name, dataUrl: await readImage(file) };

  let text = "";
  if (kind === "csv" || kind === "text") {
    text = await file.text();
  } else {
    const buf = await file.arrayBuffer();
    if (kind === "excel") {
      const w = await loadLib("xlsx");
      const wb = w.XLSX!.read(buf, { type: "array", cellDates: true });
      text = wb.SheetNames.map((n) => `# Sheet: ${n}\n${w.XLSX!.utils.sheet_to_csv(wb.Sheets[n])}`).join("\n\n");
    } else if (kind === "word") {
      const w = await loadLib("mammoth");
      text = (await w.mammoth!.extractRawText({ arrayBuffer: buf })).value;
    } else if (kind === "pdf") {
      const w = await loadLib("pdf");
      w.pdfjsLib!.GlobalWorkerOptions.workerSrc = PDF_WORKER;
      const doc = await w.pdfjsLib!.getDocument({ data: buf }).promise;
      const pages: string[] = [];
      for (let p = 1; p <= doc.numPages && pages.join("\n").length < RAW_TEXT_MAX; p++) {
        const tc = await (await doc.getPage(p)).getTextContent();
        pages.push(`# Page ${p}\n` + tc.items.map((i) => i.str ?? "").join(" "));
      }
      text = pages.join("\n\n");
      if (!text.replace(/# Page \d+/g, "").trim()) throw new Error(`${file.name} looks scanned (no text). Attach the pages as images instead.`);
    } else if (kind === "powerpoint") {
      const w = await loadLib("zip");
      const zip = await w.JSZip!.loadAsync(buf);
      const slides = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
      const out: string[] = [];
      for (const s of slides) {
        const xml = await zip.files[s].async("string");
        const words = Array.from(xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)).map((m) => m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"));
        out.push(`# Slide ${s.match(/\d+/)![0]}\n${words.join(" ")}`);
      }
      text = out.join("\n\n");
    }
  }
  text = text.slice(0, RAW_TEXT_MAX);
  if (!text.trim()) throw new Error(`${file.name} has no readable text.`);
  return { type: "file", name: file.name, kind, text };
}
