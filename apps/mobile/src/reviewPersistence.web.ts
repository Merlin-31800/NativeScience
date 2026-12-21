import type { ReviewPersistence } from "./MobileReviewStore";

// The relay identity intentionally changes on reload. This separate name
// only locates local comments, never a grant, login, device key or host pin.
export async function reviewDeviceId(
  owner: string,
  server: string,
  phoneId: string,
) {
  if (!globalThis.crypto?.subtle) return phoneId;
  const bytes = new TextEncoder().encode(JSON.stringify([server, owner]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return (
    "web-" + Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")
  );
}

interface RecordData {
  token: string;
  key?: CryptoKey;
  iv?: Uint8Array<ArrayBuffer>;
  ciphertext?: ArrayBuffer;
}

function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("nexus-mobile-reviews", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("reviews");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

// Perform the comparison and replacement in one IndexedDB transaction. A
// forgotten profile leaves a token without key or data to fence off late tabs.
async function access(
  scope: string,
  next?: RecordData,
  expected?: string,
  reset = false,
) {
  const db = await open();
  try {
    return await new Promise<RecordData | undefined>((resolve, reject) => {
      const tx = db.transaction("reviews", next ? "readwrite" : "readonly");
      const store = tx.objectStore("reviews");
      const request = store.get(scope);
      tx.onabort = () =>
        reject(tx.error ?? new Error("Review data changed in another tab"));
      tx.oncomplete = () => resolve(request.result);
      request.onsuccess = () => {
        if (!next) return;
        if (!reset && request.result?.token !== expected) {
          tx.abort();
          return;
        }
        store.put(next, scope);
      };
    });
  } finally {
    db.close();
  }
}

export function reviewPersistence(
  deviceId: string,
): ReviewPersistence | undefined {
  if (!deviceId) return;
  let key: CryptoKey | undefined;
  let token: string | undefined;
  const encoder = new TextEncoder();
  const additionalData = encoder.encode(deviceId);
  async function clear(reset: boolean) {
    const next = { token: crypto.randomUUID() };
    await access(deviceId, next, token, reset);
    key = undefined;
    token = next.token;
  }
  return {
    async read() {
      if (!globalThis.crypto?.subtle || !deviceId.startsWith("web-"))
        throw new Error("Secure browser storage unavailable");
      const row = await access(deviceId);
      token = row?.token;
      key = row?.key;
      if (!row || (!key && !row.ciphertext && !row.iv)) return [];
      if (!row.iv || !row.ciphertext || !key)
        throw new Error("Missing review data");
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: row.iv, additionalData },
        key,
        row.ciphertext,
      );
      return JSON.parse(new TextDecoder().decode(plain));
    },
    async write(items) {
      if (!items.length) return clear(false);
      key ??= await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData },
        key,
        encoder.encode(JSON.stringify(items)),
      );
      const next = { token: crypto.randomUUID(), key, iv, ciphertext };
      await access(deviceId, next, token);
      token = next.token;
    },
    clear: () => clear(true),
  };
}
