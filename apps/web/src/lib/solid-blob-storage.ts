/**
 * IndexedDB binary blob store for imported 3D CAD solids (`.step`, `.stp`, `.stl`, `.3mf`, `.obj`, `.wrl`).
 * Keeps `IgmDocument.solids` JSON lightweight (`IgmSolidRef` with `blobId`) while preserving
 * full lossless 3D files across page reloads.
 */

const DB_NAME = 'kmx-solid-blobs-v1';
const DB_VERSION = 1;
const STORE_NAME = 'blobs';

export interface StoredSolidBlob {
  blobId: string;
  filename: string;
  buffer: ArrayBuffer;
  updatedAt: number;
}

const memoryFallback = new Map<string, StoredSolidBlob>();

function openSolidBlobDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'blobId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveSolidBlob(
  blobId: string,
  filename: string,
  buffer: ArrayBuffer,
): Promise<void> {
  // Store an independent copy so detached buffers never corrupt storage
  const copy = buffer.slice(0);
  const record: StoredSolidBlob = {
    blobId,
    filename,
    buffer: copy,
    updatedAt: Date.now(),
  };
  memoryFallback.set(blobId, record);

  const db = await openSolidBlobDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function loadSolidBlob(
  blobId: string,
): Promise<{ filename: string; buffer: ArrayBuffer } | null> {
  const db = await openSolidBlobDb();
  if (db) {
    const rec = await new Promise<StoredSolidBlob | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(blobId);
        req.onsuccess = () => {
          db.close();
          resolve((req.result as StoredSolidBlob | undefined) ?? null);
        };
        req.onerror = () => {
          db.close();
          resolve(null);
        };
      } catch {
        db.close();
        resolve(null);
      }
    });
    if (rec && rec.buffer) {
      return { filename: rec.filename, buffer: rec.buffer };
    }
  }
  const mem = memoryFallback.get(blobId);
  return mem ? { filename: mem.filename, buffer: mem.buffer.slice(0) } : null;
}

export async function deleteSolidBlob(blobId: string): Promise<void> {
  memoryFallback.delete(blobId);
  const db = await openSolidBlobDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(blobId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}
