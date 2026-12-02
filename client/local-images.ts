// Browser binding for the device-local image store. Narrow declarations keep
// the plugin's shared typecheck free of the DOM library; these functions are
// reached only from the web client.

import {
  MAX_LOCAL_IMAGE_URI_LENGTH,
  LocalImageError,
  deleteLocalImage,
  listLocalImages,
  readLocalImage,
  saveLocalImage,
  type KeyValueStorage,
  type LocalImage,
} from "./local-image-store";

interface Style {
  setProperty(name: string, value: string, priority?: string): void;
}
interface FileLike {
  name: string;
  type: string;
  size: number;
}
interface FileInput {
  type: string;
  accept: string;
  multiple: boolean;
  files: ArrayLike<FileLike> | null;
  style: Style;
  addEventListener(name: string, callback: () => void): void;
  removeEventListener(name: string, callback: () => void): void;
  click(): void;
  remove(): void;
}
interface Canvas {
  width: number;
  height: number;
  getContext(id: "2d"): { drawImage(image: LoadedImage, x: number, y: number, width: number, height: number): void } | null;
  toDataURL(type?: string, quality?: number): string;
}
interface LoadedImage {
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  decode(): Promise<void>;
}
interface Reader {
  result: string | ArrayBuffer | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(file: FileLike): void;
}
interface Body {
  appendChild(node: FileInput): void;
}
declare const document: {
  body: Body;
  createElement(tag: "input"): FileInput;
  createElement(tag: "canvas"): Canvas;
};
declare const window: {
  localStorage: KeyValueStorage;
  setTimeout(callback: () => void, delay: number): number;
  addEventListener(name: string, callback: () => void): void;
  removeEventListener(name: string, callback: () => void): void;
};
declare const FileReader: new () => Reader;
declare const Image: new () => LoadedImage;
declare const crypto: { randomUUID(): string };
declare const URL: { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void };

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_EDGE = 2560;
const ATTEMPTS: ReadonlyArray<readonly [number, number]> = [[MAX_EDGE, 0.9], [1920, 0.82], [1600, 0.72], [1280, 0.65]];

const blockedStorage: KeyValueStorage = {
  getItem() { return null; },
  setItem() { throw new LocalImageError("unavailable", "This device does not allow local image storage."); },
  removeItem() { /* Nothing is stored. */ },
};
let backing: KeyValueStorage | null = null;

function storage(): KeyValueStorage {
  if (backing) return backing;
  try {
    backing = window.localStorage;
  } catch {
    // Access itself throws when the host blocks storage for this origin.
    backing = blockedStorage;
  }
  return backing;
}

// Reading a data URI pulls several megabytes out of localStorage; cache the
// strings so slider previews and gallery renders do not read them again.
const uris = new Map<string, string | null>();

export function localImageUri(id: string): string | null {
  if (uris.has(id)) return uris.get(id) ?? null;
  const uri = readLocalImage(storage(), id);
  uris.set(id, uri);
  return uri;
}

export function localImages(): LocalImage[] {
  return listLocalImages(storage());
}

export function removeLocalImage(id: string): void {
  uris.delete(id);
  deleteLocalImage(storage(), id);
}

function readAsDataUrl(file: FileLike): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result === "string" && result.startsWith("data:image/")) resolve(result);
      else reject(new LocalImageError("unsupported", "Choose an image file."));
    };
    reader.onerror = () => reject(new LocalImageError("decode", "The image could not be read."));
    reader.readAsDataURL(file);
  });
}

async function loadImage(uri: string): Promise<LoadedImage> {
  const image = new Image();
  image.src = uri;
  try { await image.decode(); } catch { throw new LocalImageError("decode", "The image could not be decoded."); }
  if (!image.naturalWidth || !image.naturalHeight) throw new LocalImageError("decode", "The image could not be decoded.");
  return image;
}

function encode(image: LoadedImage): string {
  let last: string | null = null;
  for (const [maxEdge, quality] of ATTEMPTS) {
    const scale = Math.min(1, maxEdge / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) continue;
    context.drawImage(image, 0, 0, width, height);
    let uri: string;
    try {
      // WebP keeps transparency and is smaller than JPEG; Chromium and modern
      // browsers fall back to PNG when the encoder is unavailable.
      uri = canvas.toDataURL("image/webp", quality);
      if (!uri.startsWith("data:image/webp")) uri = canvas.toDataURL("image/jpeg", quality);
    } catch {
      throw new LocalImageError("decode", "The image could not be prepared.");
    }
    if (!uri.startsWith("data:image/") || uri.length <= 6) continue;
    last = uri;
    if (uri.length <= MAX_LOCAL_IMAGE_URI_LENGTH) return uri;
  }
  if (!last) throw new LocalImageError("decode", "The image could not be prepared.");
  throw new LocalImageError("too-large", "The image is too large to keep on this device.");
}

function cleanName(name: string): string {
  return name.trim().replace(/\s+/g, " ").slice(0, 120) || "Uploaded image";
}

/** Ask for an image file. Resolves null when the picker is dismissed. */
export function pickImageFile(): Promise<FileLike | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.multiple = false;
    input.style.setProperty("position", "fixed");
    input.style.setProperty("left", "-9999px");
    input.style.setProperty("width", "1px");
    input.style.setProperty("height", "1px");
    input.style.setProperty("opacity", "0");
    let settled = false;
    const finish = (file: FileLike | null) => {
      if (settled) return;
      settled = true;
      input.removeEventListener("change", onChange);
      input.removeEventListener("cancel", onCancel);
      window.removeEventListener("focus", onFocus);
      input.remove();
      resolve(file);
    };
    const onChange = () => finish(input.files?.[0] ?? null);
    const onCancel = () => finish(null);
    const onFocus = () => window.setTimeout(() => {
      // Dismissing the dialog fires focus without a change event.
      if (!settled) finish(input.files?.[0] ?? null);
    }, 400);
    input.addEventListener("change", onChange);
    input.addEventListener("cancel", onCancel);
    window.addEventListener("focus", onFocus);
    document.body.appendChild(input);
    input.click();
  });
}

/** Pick, downscale, encode and keep an image on this device. */
export async function chooseLocalImage(protectedId?: string): Promise<LocalImage | null> {
  const file = await pickImageFile();
  if (!file) return null;
  if (!file.type.startsWith("image/")) throw new LocalImageError("unsupported", "Choose an image file.");
  if (file.size > MAX_SOURCE_BYTES) throw new LocalImageError("too-large", "The image is larger than 20 MB.");
  const uri = await readAsDataUrl(file);
  const image = await loadImage(uri);
  const prepared = encode(image);
  const entry: LocalImage = {
    id: crypto.randomUUID(),
    name: cleanName(file.name),
    type: file.type || prepared.slice(5, prepared.indexOf(";")),
    width: image.naturalWidth,
    height: image.naturalHeight,
    bytes: prepared.length,
    createdAt: Date.now(),
  };
  saveLocalImage(storage(), entry, prepared, protectedId);
  // Saving may evict older images, so cached URIs for them must not survive.
  uris.clear();
  uris.set(entry.id, prepared);
  return entry;
}

export { LocalImageError, type LocalImage };
