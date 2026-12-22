import { cuttingPresetSchema, DEFAULT_MILL_PRESETS, EXAMPLE_CUTTING_DATA, parseMachiningRecord } from '@kmxcnc/cam-engine';
import type { MachiningDataKind } from '@kmxcnc/igm';
import type { KmxPlugin } from '@kmxcnc/plugin-sdk';
import { loadCuttingPresets, loadGlobalToolLibrary } from './global-tool-library-storage';

const examples = [
  { id: 'aluminum-6061', revision: '1', name: 'Aluminum 6061', data: { group: 'Aluminum', grade: '6061' } },
  { id: 'hardwood', revision: '1', name: 'Hardwood', data: { group: 'Wood' } },
  { id: 'mild-steel', revision: '1', name: 'Mild Steel', data: { group: 'Steel' } },
  { id: 'gray-cast-iron', revision: '1', name: 'Gray Cast Iron', data: { group: 'Cast iron' } },
  { id: 'acrylic', revision: '1', name: 'Acrylic', data: { group: 'Plastic', grade: 'PMMA' } },
  { id: 'plywood-mdf', revision: '1', name: 'Plywood / MDF', data: { group: 'Wood' } },
];

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') throw new Error('IndexedDB unavailable');
    const request = indexedDB.open('kmxcnc-machining-data', 3);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Machining data upgrade blocked; close other tabs and retry'));
    };
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      const materials = db.objectStoreNames.contains('material')
        ? request.transaction!.objectStore('material') : db.createObjectStore('material', { keyPath: 'id' });
      if (oldVersion < 2) for (const example of examples) {
        const existing = materials.getKey(example.id);
        existing.onsuccess = () => { if (existing.result === undefined) materials.add(example); };
      }
      if (!db.objectStoreNames.contains('machine')) {
        db.createObjectStore('machine', { keyPath: 'id' });
      } else {
        const machines = request.transaction!.objectStore('machine').openCursor();
        machines.onsuccess = () => {
          const cursor = machines.result;
          if (!cursor) return;
          const row = cursor.value;
          const coolant = row.data?.coolant;
          if (Array.isArray(coolant) && coolant.includes('off')) {
            row.data.coolant = coolant.filter(mode => mode !== 'off');
            cursor.update(row);
          }
          cursor.continue();
        };
      }
      const recommendations = db.createObjectStore('recommendation', { keyPath: 'id' });
      for (const { material, cutterMaterial, vc, fz } of EXAMPLE_CUTTING_DATA) {
        recommendations.add(parseMachiningRecord('recommendation', {
          id: `example-${material.toLowerCase().replaceAll(' ', '-')}-${cutterMaterial}-6mm`,
          name: `Example (unverified) — ${material} Ø6 mm ${cutterMaterial === 'hss' ? 'HSS' : 'Carbide'}`,
          revision: '1',
          data: { material, cutterMaterial, toolType: 'flat', minDiameter: 6, maxDiameter: 6, vc, fz,
            notes: 'Unverified light side milling example. Check tool data, coolant and machine limits before use.' },
        }));
      }
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

async function transact<T>(
  kind: 'machine' | 'material' | 'recommendation',
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(kind, mode);
      tx.onabort = () => reject(tx.error ?? new Error(`Local ${kind} transaction aborted`));
      const request = run(tx.objectStore(kind));
      tx.oncomplete = () => resolve(request.result);
    });
  } finally {
    db.close();
  }
}

// The global library has no revision column. Fingerprint the normalized payload.
function revision(data: unknown): string {
  let hash = 2166136261;
  for (const char of JSON.stringify(data)) {
    hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  }
  return (hash >>> 0).toString(16);
}

async function list(kind: MachiningDataKind, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (kind === 'tool') {
    const tools = await loadGlobalToolLibrary();
    signal?.throwIfAborted();
    return tools.map(data => parseMachiningRecord(kind, {
      id: String(data.number), name: data.name || `T${data.number}`, revision: revision(data), data,
    }));
  }
  if (kind === 'recipe') {
    const presets = await loadCuttingPresets() ?? DEFAULT_MILL_PRESETS.map(p => cuttingPresetSchema.parse(p));
    signal?.throwIfAborted();
    // Keep the full CuttingPreset here; snapshot parsing selects the job-level fields.
    return presets.map(data => ({ id: data.id, name: data.name, revision: revision(data), data }));
  }
  const rows = await transact(kind, 'readonly', store => store.getAll());
  signal?.throwIfAborted();
  return rows.map(row => parseMachiningRecord(kind, row));
}

export const localMachiningDataPlugin: KmxPlugin = {
  id: 'local-machining-data',
  name: 'Local machining data',
  description: 'Offline materials, machine profiles, tools, recommendations and cutting recipes. Select in CAM → Job Setup.',
  version: '1.0.0',
  machiningDataProviders: [{
    id: 'local',
    name: 'Local library',
    kinds: ['material', 'machine', 'tool', 'recipe', 'recommendation'],
    offline: true,
    writable: ['material', 'machine', 'recommendation'],
    list,
    async remove(kind, id) {
      if (kind === 'tool' || kind === 'recipe') throw new Error(`Read-only library: ${kind}`);
      await transact(kind, 'readwrite', store => store.delete(id));
    },
    async save(kind, record) {
      if (kind === 'tool' || kind === 'recipe') throw new Error(`Read-only library: ${kind}`);
      const parsed = parseMachiningRecord(kind, record);
      const saved = { ...parsed, revision: crypto.getRandomValues(new Uint32Array(4)).join('-') };
      await transact(kind, 'readwrite', store => store.put(saved));
    },
  }],
};
