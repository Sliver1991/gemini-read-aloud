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

function normalizePolicy(maxBytesOrPolicy) {
  if (typeof maxBytesOrPolicy === 'number' && Number.isFinite(maxBytesOrPolicy)) {
    return { maxBytes: maxBytesOrPolicy, ttlMs: null };
  }
  const p = maxBytesOrPolicy && typeof maxBytesOrPolicy === 'object' ? maxBytesOrPolicy : {};
  const maxBytes =
    typeof p.maxBytes === 'number' && Number.isFinite(p.maxBytes) && p.maxBytes > 0
      ? p.maxBytes
      : BATCH_LIMITS.DEFAULT_CACHE_MAX_BYTES;
  const ttlMs =
    typeof p.ttlMs === 'number' && Number.isFinite(p.ttlMs) && p.ttlMs > 0
      ? p.ttlMs
      : null;
  return { maxBytes, ttlMs };
}

function isRecordExpired(record, ttlMs, now = Date.now()) {
  if (!ttlMs || ttlMs <= 0) return false;
  const createdAt = record?.createdAt ?? record?.lastAccessedAt ?? 0;
  return now - createdAt > ttlMs;
}

export async function getCachedBatch(key, policy = {}) {
  const { ttlMs } = normalizePolicy(policy);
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
      const now = Date.now();
      if (isRecordExpired(record, ttlMs, now)) {
        store.delete(key);
        resolve(null);
        return;
      }
      record.lastAccessedAt = now;
      store.put(record);
      resolve(record);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function putCachedBatch(record, maxBytesOrPolicy = BATCH_LIMITS.DEFAULT_CACHE_MAX_BYTES) {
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

  return evictToLimit(maxBytesOrPolicy);
}

export async function evictToLimit(maxBytesOrPolicy = BATCH_LIMITS.DEFAULT_CACHE_MAX_BYTES) {
  const { maxBytes, ttlMs } = normalizePolicy(maxBytesOrPolicy);
  const now = Date.now();
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const idx = store.index('lastAccessedAt');
    const kept = [];
    let totalBytes = 0;

    const cursorReq = idx.openCursor(); // oldest first
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        const val = cursor.value;
        if (isRecordExpired(val, ttlMs, now)) {
          cursor.delete();
        } else {
          const byteSize = val.byteSize || 0;
          kept.push({ key: val.key, byteSize });
          totalBytes += byteSize;
        }
        cursor.continue();
        return;
      }

      let i = 0;
      while (totalBytes > maxBytes && i < kept.length) {
        store.delete(kept[i].key);
        totalBytes -= kept[i].byteSize;
        i++;
      }
      const remainingCount = kept.length - i;
      tx._finalStats = { count: remainingCount, totalBytes: Math.max(0, totalBytes) };
    };
    tx.oncomplete = () => resolve(tx._finalStats || { count: 0, totalBytes: 0 });
    tx.onerror = () => reject(tx.error);
  });
}

export async function getCacheStats(policy = {}) {
  if (policy && (policy.ttlMs || policy.maxBytes)) {
    return evictToLimit(policy);
  }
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
