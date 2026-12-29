import { BATCH_LIMITS } from '../shared/constants.js';

const DB_NAME = 'gemini_read_aloud_cache';
const DB_VERSION = 1;
const STORE_NAME = 'batches';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

export async function getCachedBatch(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(key);
    req.onsuccess = () => {
      const record = req.result;
      if (!record) {
        resolve(null);
        return;
      }
      record.lastAccessedAt = Date.now();
      store.put(record);
      resolve(record);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function putCachedBatch(record, maxBytes = BATCH_LIMITS.DEFAULT_CACHE_MAX_BYTES) {
  const db = await openDb();
  const now = Date.now();
  const entry = {
    key: record.key,
    wavBlob: record.wavBlob,
    durationSec: record.durationSec,
    alignment: record.alignment,
    byteSize: record.wavBlob?.size ?? record.byteSize ?? 0,
    tierId: record.tierId || null,
    createdAt: record.createdAt || now,
    lastAccessedAt: now,
  };

  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(entry);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

  await evictToLimit(maxBytes);
}

export async function evictToLimit(maxBytes = BATCH_LIMITS.DEFAULT_CACHE_MAX_BYTES) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const idx = store.index('lastAccessedAt');
    const entries = [];
    let totalBytes = 0;

    const cursorReq = idx.openCursor(); // oldest first
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        const val = cursor.value;
        entries.push({ key: val.key, byteSize: val.byteSize || 0 });
        totalBytes += val.byteSize || 0;
        cursor.continue();
        return;
      }
      let i = 0;
      while (totalBytes > maxBytes && i < entries.length) {
        store.delete(entries[i].key);
        totalBytes -= entries[i].byteSize;
        i++;
      }
    };
    tx.oncomplete = () => resolve(totalBytes);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getCacheStats() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      let totalBytes = 0;
      for (const it of items) totalBytes += it.byteSize || 0;
      resolve({ count: items.length, totalBytes });
    };
    req.onerror = () => reject(req.error);
  });
}

export async function clearCache() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
