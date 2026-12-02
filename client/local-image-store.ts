// Device-local image store. Only an image id is written to host settings, so
// host polling stays small and uploads never leave the device. The browser
// binding lives in `local-images.ts`; this module stays DOM-free for tests.

export const LOCAL_IMAGE_PREFIX = "paseo-background:local-image:v1:";
export const LOCAL_IMAGE_INDEX = "paseo-background:local-images:v1";
/** A data URI longer than this is rejected before it can exhaust device storage. */
export const MAX_LOCAL_IMAGE_URI_LENGTH = 3_000_000;
/** Chromium allows about 5,000,000 characters per origin; leave headroom for other keys. */
export const MAX_LOCAL_TOTAL_URI_LENGTH = 4_500_000;
/** Newest first; the oldest image is evicted when this many are kept. */
export const MAX_LOCAL_IMAGES = 12;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LocalImage {
  id: string;
  name: string;
  type: string;
  width: number;
  height: number;
  /** Length of the stored data URI, in characters. */
  bytes: number;
  createdAt: number;
}

export type LocalImageErrorCode = "unavailable" | "quota" | "too-large" | "unsupported" | "decode";

export class LocalImageError extends Error {
  constructor(readonly code: LocalImageErrorCode, message: string) {
    super(message);
    this.name = "LocalImageError";
  }
}

export function localImageKey(id: string): string {
  return `${LOCAL_IMAGE_PREFIX}${id}`;
}

function isImage(image: unknown): image is LocalImage {
  if (!image || typeof image !== "object") return false;
  const value = image as Record<string, unknown>;
  return typeof value.id === "string" && value.id.length > 0 && value.id.length <= 120 &&
    typeof value.name === "string" && value.name.length <= 200 &&
    typeof value.type === "string" &&
    typeof value.width === "number" && Number.isFinite(value.width) && value.width > 0 &&
    typeof value.height === "number" && Number.isFinite(value.height) && value.height > 0 &&
    typeof value.bytes === "number" && Number.isFinite(value.bytes) && value.bytes >= 0 &&
    typeof value.createdAt === "number" && Number.isFinite(value.createdAt);
}

function readIndex(storage: KeyValueStorage): LocalImage[] {
  let raw: string | null = null;
  try { raw = storage.getItem(LOCAL_IMAGE_INDEX); } catch { return []; }
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    return parsed.filter((image): image is LocalImage => {
      if (!isImage(image) || seen.has(image.id)) return false;
      seen.add(image.id);
      return true;
    });
  } catch { return []; }
}

/** Stored images present on this device, newest first. */
export function listLocalImages(storage: KeyValueStorage): LocalImage[] {
  const images = readIndex(storage);
  return images.filter((image) => readLocalImage(storage, image.id) !== null);
}

export function readLocalImage(storage: KeyValueStorage, id: string): string | null {
  if (!id) return null;
  try {
    const uri = storage.getItem(localImageKey(id));
    return uri?.startsWith("data:image/") ? uri : null;
  } catch { return null; }
}

function isQuota(error: unknown): boolean {
  const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED";
}

function storageError(error: unknown): LocalImageError {
  if (isQuota(error)) return new LocalImageError("quota", "This device has no room left for the image.");
  return new LocalImageError("unavailable", "This device does not allow local image storage.");
}

export function saveLocalImage(storage: KeyValueStorage, image: LocalImage, uri: string, protectedId?: string): void {
  if (!uri.startsWith("data:image/")) throw new LocalImageError("unsupported", "Choose an image file.");
  if (uri.length > MAX_LOCAL_IMAGE_URI_LENGTH) {
    throw new LocalImageError("too-large", "The image is too large to keep on this device.");
  }
  const key = localImageKey(image.id);
  const kept = readIndex(storage).filter((entry) => entry.id !== image.id);
  const evictedIds = new Set<string>();
  const backups: Array<{ id: string; uri: string }> = [];

  const evict = (entry: LocalImage) => {
    const bytes = readLocalImage(storage, entry.id);
    if (bytes !== null) backups.push({ id: entry.id, uri: bytes });
    evictedIds.add(entry.id);
    try { storage.removeItem(localImageKey(entry.id)); } catch { /* Best effort. */ }
  };
  const restore = () => {
    for (const backup of backups) {
      try { storage.setItem(localImageKey(backup.id), backup.uri); } catch { /* Best effort. */ }
    }
  };
  const fail = (error: LocalImageError): never => {
    try { storage.removeItem(key); } catch { /* Best effort. */ }
    restore();
    throw error;
  };

  // Bytes and the index live in separate keys, so evicting an entry from the
  // index alone does not release quota. Write the new bytes, and when the
  // origin is full, free the oldest upload and retry instead of failing.
  // The saved background is protected: losing it would leave host settings
  // pointing at an id this device no longer has.
  for (;;) {
    try { storage.setItem(key, uri); break; }
    catch (error) {
      if (!isQuota(error)) throw storageError(error);
      // `kept` is newest first; free the oldest entry that still has bytes.
      let oldest: LocalImage | undefined;
      for (let index = kept.length - 1; index >= 0; index--) {
        const entry = kept[index];
        if (!evictedIds.has(entry.id) && entry.id !== protectedId) { oldest = entry; break; }
      }
      if (!oldest) throw fail(storageError(error));
      evict(oldest);
    }
  }

  const ordered: LocalImage[] = [{ ...image, bytes: uri.length }, ...kept.filter((entry) => !evictedIds.has(entry.id))];
  const sizes = new Map(ordered.map((entry) => [
    entry.id,
    entry.id === image.id ? uri.length : readLocalImage(storage, entry.id)?.length ?? 0,
  ]));
  let total = ordered.reduce((sum, entry) => sum + (sizes.get(entry.id) ?? 0), 0);
  // Keep the newest images within both the count and the origin's storage budget.
  while (ordered.length > 1 && (ordered.length > MAX_LOCAL_IMAGES || total > MAX_LOCAL_TOTAL_URI_LENGTH)) {
    let index = ordered.length - 1;
    if (ordered[index].id === protectedId) index--;
    if (index < 1) throw fail(new LocalImageError("quota", "This device has no room while keeping the current background."));
    const [evicted] = ordered.splice(index, 1);
    total -= sizes.get(evicted.id) ?? 0;
    evict(evicted);
  }
  try {
    storage.setItem(LOCAL_IMAGE_INDEX, JSON.stringify(ordered));
  } catch (error) {
    throw fail(storageError(error));
  }
}

export function deleteLocalImage(storage: KeyValueStorage, id: string): void {
  try { storage.removeItem(localImageKey(id)); } catch { /* Best effort. */ }
  const remaining = readIndex(storage).filter((entry) => entry.id !== id);
  try { storage.setItem(LOCAL_IMAGE_INDEX, JSON.stringify(remaining)); } catch { /* Best effort. */ }
}
