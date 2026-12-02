import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LOCAL_IMAGE_INDEX,
  LocalImageError,
  MAX_LOCAL_IMAGES,
  MAX_LOCAL_IMAGE_URI_LENGTH,
  MAX_LOCAL_TOTAL_URI_LENGTH,
  deleteLocalImage,
  listLocalImages,
  localImageKey,
  readLocalImage,
  saveLocalImage,
  type KeyValueStorage,
  type LocalImage,
} from "../client/local-image-store";

class MemoryStorage implements KeyValueStorage {
  readonly map = new Map<string, string>();
  limit = Infinity;
  totalLimit = Infinity;
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) {
    let total = value.length;
    for (const [other, stored] of this.map) if (other !== key) total += stored.length;
    if (value.length > this.limit || total > this.totalLimit) {
      const error = new Error("quota");
      error.name = "QuotaExceededError";
      throw error;
    }
    this.map.set(key, value);
  }
  removeItem(key: string) { this.map.delete(key); }
}

const uri = (fill = "A") => `data:image/webp;base64,${fill.repeat(64)}`;
const image = (id: string, createdAt = 1): LocalImage => ({ id, name: id, type: "image/webp", width: 100, height: 80, bytes: 0, createdAt });

test("stores, lists newest first, and deletes device-local images", () => {
  const storage = new MemoryStorage();
  saveLocalImage(storage, image("first"), uri("A"));
  saveLocalImage(storage, image("second", 2), uri("B"));
  assert.equal(readLocalImage(storage, "first"), uri("A"));
  assert.deepEqual(listLocalImages(storage).map((item) => item.id), ["second", "first"]);
  assert.equal(listLocalImages(storage)[0].bytes, uri("B").length);
  deleteLocalImage(storage, "second");
  assert.equal(readLocalImage(storage, "second"), null);
  assert.deepEqual(listLocalImages(storage).map((item) => item.id), ["first"]);
});

test("re-saving an id replaces its bytes without duplicating the gallery entry", () => {
  const storage = new MemoryStorage();
  saveLocalImage(storage, image("same"), uri("A"));
  saveLocalImage(storage, image("same", 2), uri("B"));
  assert.equal(readLocalImage(storage, "same"), uri("B"));
  assert.deepEqual(listLocalImages(storage).map((item) => item.id), ["same"]);
});

test("keeps the newest images and removes evicted bytes", () => {
  const storage = new MemoryStorage();
  for (let index = 0; index < MAX_LOCAL_IMAGES + 2; index++) saveLocalImage(storage, image(`image-${index}`, index), uri());
  const listed = listLocalImages(storage);
  assert.equal(listed.length, MAX_LOCAL_IMAGES);
  assert.equal(listed[0].id, `image-${MAX_LOCAL_IMAGES + 1}`);
  assert.equal(readLocalImage(storage, "image-0"), null);
  assert.equal(storage.getItem(localImageKey("image-0")), null);
});

test("evicts the oldest images to stay within the device storage budget", () => {
  const storage = new MemoryStorage();
  const prefix = "data:image/webp;base64,";
  const large = (fill: string) => `${prefix}${fill.repeat(MAX_LOCAL_IMAGE_URI_LENGTH - prefix.length)}`;
  assert.ok(MAX_LOCAL_IMAGE_URI_LENGTH * 2 > MAX_LOCAL_TOTAL_URI_LENGTH);
  saveLocalImage(storage, image("old", 1), large("A"));
  saveLocalImage(storage, image("new", 2), large("B"));
  assert.deepEqual(listLocalImages(storage).map((item) => item.id), ["new"]);
  assert.equal(readLocalImage(storage, "old"), null);
  assert.equal(storage.getItem(localImageKey("old")), null);
});

test("frees the oldest upload when the device is already full", () => {
  const storage = new MemoryStorage();
  const first = uri("A"), second = uri("B"), third = uri("C");
  saveLocalImage(storage, image("first", 1), first);
  saveLocalImage(storage, image("second", 2), second);
  const indexLength = storage.getItem(LOCAL_IMAGE_INDEX)!.length;
  // No room for a third image until the oldest bytes are released.
  storage.totalLimit = first.length + second.length + indexLength + third.length - 10;
  saveLocalImage(storage, image("third", 3), third);
  assert.equal(readLocalImage(storage, "first"), null);
  assert.deepEqual(listLocalImages(storage).map((item) => item.id), ["third", "second"]);
});

test("keeps the saved background when an upload needs room", () => {
  const storage = new MemoryStorage();
  const first = uri("A"), second = uri("B"), third = uri("C");
  saveLocalImage(storage, image("first", 1), first);
  saveLocalImage(storage, image("second", 2), second);
  const indexLength = storage.getItem(LOCAL_IMAGE_INDEX)!.length;
  storage.totalLimit = first.length + second.length + indexLength + third.length - 10;
  saveLocalImage(storage, image("third", 3), third, "first");
  assert.equal(readLocalImage(storage, "first"), first);
  assert.equal(readLocalImage(storage, "second"), null);
  assert.deepEqual(listLocalImages(storage).map((item) => item.id), ["third", "first"]);
});

test("restores evicted images when an upload cannot fit next to the saved background", () => {
  const storage = new MemoryStorage();
  const prefix = "data:image/webp;base64,";
  const sized = (length: number, fill: string) => `${prefix}${fill.repeat(length - prefix.length)}`;
  const first = sized(85, "A"), second = sized(500, "B"), third = sized(700, "C");
  saveLocalImage(storage, image("first", 1), first);
  saveLocalImage(storage, image("second", 2), second);
  const indexBefore = storage.getItem(LOCAL_IMAGE_INDEX);
  storage.totalLimit = first.length + second.length + indexBefore!.length;

  assert.throws(() => saveLocalImage(storage, image("third", 3), third, "first"), (error: unknown) =>
    error instanceof LocalImageError && error.code === "quota");
  assert.equal(readLocalImage(storage, "third"), null);
  assert.equal(storage.getItem(localImageKey("third")), null);
  // Freeing the second image is still not enough, so it must come back.
  assert.equal(readLocalImage(storage, "first"), first);
  assert.equal(readLocalImage(storage, "second"), second);
  assert.deepEqual(listLocalImages(storage).map((item) => item.id), ["second", "first"]);
  assert.equal(storage.getItem(LOCAL_IMAGE_INDEX), indexBefore);
});

test("ignores gallery entries whose bytes are gone or whose shape is invalid", () => {
  const storage = new MemoryStorage();
  saveLocalImage(storage, image("present"), uri());
  storage.setItem(LOCAL_IMAGE_INDEX, JSON.stringify([{ id: "ghost", name: "ghost", type: "image/webp", width: 1, height: 1, bytes: 1, createdAt: 1 }, { id: "" }, "nope", image("present")]));
  assert.deepEqual(listLocalImages(storage).map((item) => item.id), ["present"]);
});

test("rejects oversized payloads and reports device quota errors without keeping partial state", () => {
  const storage = new MemoryStorage();
  assert.throws(() => saveLocalImage(storage, image("huge"), `data:image/webp;base64,${"A".repeat(MAX_LOCAL_IMAGE_URI_LENGTH)}`), (error: unknown) =>
    error instanceof LocalImageError && error.code === "too-large");
  assert.throws(() => saveLocalImage(storage, image("text"), "data:text/plain,hello"), (error: unknown) =>
    error instanceof LocalImageError && error.code === "unsupported");

  storage.limit = 99;
  assert.throws(() => saveLocalImage(storage, image("quota"), uri()), (error: unknown) =>
    error instanceof LocalImageError && error.code === "quota");
  assert.equal(storage.getItem(localImageKey("quota")), null);
  assert.deepEqual(listLocalImages(storage), []);
});

test("a blocked storage backend never throws while reading or listing", () => {
  const storage: KeyValueStorage = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
    removeItem() { throw new Error("blocked"); },
  };
  assert.equal(readLocalImage(storage, "any"), null);
  assert.deepEqual(listLocalImages(storage), []);
  assert.doesNotThrow(() => deleteLocalImage(storage, "any"));
});
