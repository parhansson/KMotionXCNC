import { undercutHead, type IgmTool, type IgmToolType, type MachiningRecord } from '@kmxcnc/igm';
import { isUndercut } from './undercut-tools';
import { parseToolTable } from '@kmxcnc/cnc-core';
import { cuttingPresetSchema, EXAMPLE_RECIPES, parseMachiningRecord, type CuttingPreset } from '@kmxcnc/cam-engine';

const DB_NAME = 'kmxcnc-tool-library';
const DB_VERSION = 3;
const TOOLS_STORE = 'tools';
const MESHES_STORE = 'meshes';
const PRESETS_STORE = 'presets';
const GLOBAL_TOOLS_KEY = 'global';
const GLOBAL_PRESETS_KEY = 'global';

/** Add examples once, without rewriting legacy records, collisions or deliberately empty libraries. */
export function withRecipeExamples<T extends { id: string }>(rows: T[]) {
  const ids = new Set(rows.map(row => row?.id));
  return rows.length ? [...rows, ...EXAMPLE_RECIPES.filter(row => !ids.has(row.id))] : rows;
}

export const cutterMaterials: readonly NonNullable<IgmTool['cutterMaterial']>[] = [
  'hss', 'carbide', 'ceramic', 'pcd', 'other',
];

const VALID_TOOL_TYPES = new Set<IgmToolType>([
  'flat',
  'ball',
  'bullnose',
  'tslot',
  'dovetail',
  'vbit',
  'drill',
  'laser',
  'custom',
]);

export interface StoredToolMeshRecord {
  name: string;
  bytes: ArrayBuffer;
  updatedAt: string;
}

export interface ToolLibraryFileFormat {
  version: 1;
  savedAt: string;
  tools: IgmTool[];
}

export interface CuttingPresetsFileFormat {
  version: 1;
  savedAt: string;
  presets: CuttingPreset[];
}

function openLibraryDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(TOOLS_STORE)) {
          db.createObjectStore(TOOLS_STORE);
        }
        if (!db.objectStoreNames.contains(MESHES_STORE)) {
          db.createObjectStore(MESHES_STORE, { keyPath: 'name' });
        }
        if (!db.objectStoreNames.contains(PRESETS_STORE)) {
          db.createObjectStore(PRESETS_STORE);
        } else {
          const store = req.transaction!.objectStore(PRESETS_STORE);
          const prior = store.get(GLOBAL_PRESETS_KEY);
          prior.onsuccess = () => {
            if (Array.isArray(prior.result)) store.put(withRecipeExamples(prior.result), GLOBAL_PRESETS_KEY);
          };
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function sanitizeTool(raw: unknown): IgmTool | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const num = Math.trunc(Number(obj.number));
  if (!Number.isFinite(num) || num <= 0) return null;
  const type =
    typeof obj.type === 'string' && VALID_TOOL_TYPES.has(obj.type as IgmToolType)
      ? (obj.type as IgmToolType)
      : 'flat';
  const diameter = Math.max(0.01, Number(obj.diameter) || 6);
  const length = Math.max(0, Number(obj.length) || 40);

  const tool: IgmTool = {
    number: num,
    type,
    diameter,
    length,
    ...(typeof obj.id === 'number' && Number.isFinite(obj.id) ? { id: obj.id } : {}),
    ...(typeof obj.xOffset === 'number' && Number.isFinite(obj.xOffset) ? { xOffset: obj.xOffset } : {}),
    ...(typeof obj.yOffset === 'number' && Number.isFinite(obj.yOffset) ? { yOffset: obj.yOffset } : {}),
    ...(typeof obj.cornerRadius === 'number' && Number.isFinite(obj.cornerRadius)
      ? { cornerRadius: obj.cornerRadius }
      : {}),
    ...(typeof obj.tipAngleDeg === 'number' && Number.isFinite(obj.tipAngleDeg)
      ? { tipAngleDeg: obj.tipAngleDeg }
      : {}),
    ...(typeof obj.laserPpi === 'number' && Number.isFinite(obj.laserPpi) && obj.laserPpi > 0
      ? { laserPpi: obj.laserPpi }
      : {}),
    ...(typeof obj.laserPowerPct === 'number' &&
    Number.isFinite(obj.laserPowerPct) &&
    obj.laserPowerPct >= 0
      ? { laserPowerPct: Math.min(100, obj.laserPowerPct) }
      : {}),
    ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim() } : {}),
    ...(typeof obj.shapeFile === 'string' && obj.shapeFile.trim()
      ? { shapeFile: obj.shapeFile.trim() }
      : {}),
  };
  const material = cutterMaterials.find(value => value === obj.cutterMaterial);
  if (material) tool.cutterMaterial = material;
  if (typeof obj.coating === 'string' && obj.coating.trim()) tool.coating = obj.coating.trim();
  if (typeof obj.flutes === 'number' && Number.isSafeInteger(obj.flutes) && obj.flutes > 0) {
    tool.flutes = obj.flutes;
  }
  if (isUndercut(type)) {
    // Never substitute legacy diameter/length defaults for a missing head dimension.
    if (typeof obj.diameter !== 'number' || typeof obj.length !== 'number' ||
        typeof obj.headHeight !== 'number' || typeof obj.neckDiameter !== 'number') return null;
    tool.diameter = obj.diameter;
    tool.length = obj.length;
    tool.headHeight = obj.headHeight;
    tool.neckDiameter = obj.neckDiameter;
    for (const field of ['neckLength', 'shankDiameter'] as const) {
      if (obj[field] === undefined) continue;
      if (typeof obj[field] !== 'number') return null;
      tool[field] = obj[field];
    }
    if (obj.centerCutting !== undefined) {
      if (typeof obj.centerCutting !== 'boolean') return null;
      tool.centerCutting = obj.centerCutting;
    }
    if (obj.holder !== undefined) {
      const holder = obj.holder as IgmTool['holder'];
      if (!Array.isArray(holder?.segments) || !holder.segments.every((s) =>
        s && [s.height, s.bottomDiameter, s.topDiameter].every((v) => Number.isFinite(v) && v > 0)
      )) return null;
      tool.holder = holder;
    }
    try {
      undercutHead(tool);
    } catch {
      return null;
    }
  }
  return tool;
}

export type ToolTemplate = MachiningRecord<'tool'>;

function fromNumberedTool({ number: _slot, ...data }: IgmTool): ToolTemplate {
  return {
    id: crypto.randomUUID(), revision: '1',
    name: data.name?.trim() || `${data.type} Ø${data.diameter} mm`, data,
  };
}

function validateTemplates(rows: unknown): ToolTemplate[] {
  if (!Array.isArray(rows)) throw new Error('Expected tool templates');
  const ids = new Set<string>();
  return rows.map(row => {
    const record = parseMachiningRecord('tool', row);
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(record.id) || ids.has(record.id.toLowerCase())) {
      throw new Error('Expected unique tool template UUIDs');
    }
    ids.add(record.id.toLowerCase());
    return record;
  });
}

export async function loadGlobalToolLibrary(): Promise<ToolTemplate[]> {
  const db = await openLibraryDb();
  if (!db) return [];
  return new Promise((resolve, reject) => {
    // Serialize first reads across tabs. Only publish generated IDs once committed.
    const tx = db.transaction(TOOLS_STORE, 'readwrite');
    const store = tx.objectStore(TOOLS_STORE);
    const req = store.get(GLOBAL_TOOLS_KEY);
    let tools: ToolTemplate[] = [];
    tx.oncomplete = () => resolve(tools);
    tx.onabort = () => reject(tx.error ?? new Error('Failed to load global tool library'));
    req.onsuccess = () => {
      try {
        const raw: unknown = req.result;
        if (raw === undefined) return;
        if (!Array.isArray(raw)) throw new Error('Invalid tool library');
        let migrated = false;
        tools = validateTemplates(raw.map(row => {
          if (!Number.isInteger(row?.number)) return row;
          migrated = true;
          return fromNumberedTool(row);
        }));
        if (migrated) store.put(tools, GLOBAL_TOOLS_KEY);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
  });
}

export async function saveGlobalToolLibrary(tools: readonly ToolTemplate[]): Promise<void> {
  const cleaned = validateTemplates(tools);
  const db = await openLibraryDb();
  if (!db) throw new Error('Tool library storage unavailable');
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TOOLS_STORE, 'readwrite');
    tx.objectStore(TOOLS_STORE).put(cleaned, GLOBAL_TOOLS_KEY);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Failed to save global tool library'));
  });
}

/** Portable `.tool-templates.json` preserves identities across libraries. */
export function serializeToolTemplates(templates: readonly ToolTemplate[]): string {
  return `${JSON.stringify({ version: 1, templates: validateTemplates(templates) }, null, 2)}\n`;
}

export function parseToolTemplates(text: string, filename: string): ToolTemplate[] {
  if (/\.(tbl|tools\.json)$/i.test(filename)) {
    return validateTemplates(parseToolLibraryFile(text, filename).map(fromNumberedTool));
  }
  const file = JSON.parse(text);
  if (file?.version !== 1) throw new Error('Unsupported tool template version');
  return validateTemplates(file.templates);
}

export async function listLibraryToolMeshes(): Promise<string[]> {
  const db = await openLibraryDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(MESHES_STORE, 'readonly');
      const req = tx.objectStore(MESHES_STORE).getAllKeys();
      req.onsuccess = () => {
        const keys = Array.isArray(req.result)
          ? req.result
              .filter((k): k is string => typeof k === 'string')
              .sort((a, b) => a.localeCompare(b))
          : [];
        resolve(keys);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function getLibraryToolMesh(filename: string): Promise<ArrayBuffer | null> {
  const baseName = filename.trim().replace(/^.*[\\/]/, '');
  if (!baseName) return null;
  const db = await openLibraryDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(MESHES_STORE, 'readonly');
      const req = tx.objectStore(MESHES_STORE).get(baseName);
      req.onsuccess = () => {
        const rec = req.result as StoredToolMeshRecord | undefined;
        resolve(rec?.bytes instanceof ArrayBuffer ? rec.bytes : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putLibraryToolMesh(filename: string, bytes: ArrayBuffer): Promise<void> {
  const baseName = filename.trim().replace(/^.*[\\/]/, '');
  if (!baseName) return;
  const db = await openLibraryDb();
  if (!db) return;
  const record: StoredToolMeshRecord = {
    name: baseName,
    bytes,
    updatedAt: new Date().toISOString(),
  };
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(MESHES_STORE, 'readwrite');
      tx.objectStore(MESHES_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to store 3D tool mesh'));
    } catch (err) {
      reject(err);
    }
  });
}

export async function deleteLibraryToolMesh(filename: string): Promise<void> {
  const baseName = filename.trim().replace(/^.*[\\/]/, '');
  if (!baseName) return;
  const db = await openLibraryDb();
  if (!db) return;
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(MESHES_STORE, 'readwrite');
      tx.objectStore(MESHES_STORE).delete(baseName);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to delete 3D tool mesh'));
    } catch (err) {
      reject(err);
    }
  });
}

/** Serializes a tool list to portable `.tools.json` format (keeping only `shapeFile` references). */
export function serializeToolLibraryJson(tools: readonly IgmTool[]): string {
  const payload: ToolLibraryFileFormat = {
    version: 1,
    savedAt: new Date().toISOString(),
    tools: [...tools].sort((a, b) => a.number - b.number),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Parses either `.tools.json` (array or `{ version, tools }`) or KMotionX `.tbl` text. */
export function parseToolLibraryFile(content: string, filename: string): IgmTool[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  if (filename.toLowerCase().endsWith('.tbl') || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return parseToolTable(content, 'in');
  }

  const parsed = JSON.parse(trimmed) as unknown;
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { tools?: unknown }).tools)
      ? (parsed as { tools: unknown[] }).tools
      : [];

  return rawList
    .map(sanitizeTool)
    .filter((t): t is IgmTool => t !== null)
    .sort((a, b) => a.number - b.number);
}

function sanitizePreset(raw: unknown): CuttingPreset | null {
  const res = cuttingPresetSchema.safeParse(raw);
  return res.success ? res.data : null;
}

/**
 * Loads saved cutting presets from IndexedDB. Returns `null` when no record has been
 * persisted yet so callers can seed built-in defaults on first run.
 */
export async function loadCuttingPresets(): Promise<CuttingPreset[] | null> {
  const db = await openLibraryDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PRESETS_STORE, 'readonly');
      const req = tx.objectStore(PRESETS_STORE).get(GLOBAL_PRESETS_KEY);
      req.onsuccess = () => {
        const raw = req.result;
        if (raw === undefined) {
          resolve(null);
          return;
        }
        if (!Array.isArray(raw)) {
          resolve([]);
          return;
        }
        resolve(raw.map(sanitizePreset).filter((p): p is CuttingPreset => p !== null));
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveCuttingPresets(presets: readonly CuttingPreset[]): Promise<void> {
  const db = await openLibraryDb();
  if (!db) return;
  const cleaned = presets.map(sanitizePreset).filter((p): p is CuttingPreset => p !== null);
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(PRESETS_STORE, 'readwrite');
      tx.objectStore(PRESETS_STORE).put(cleaned, GLOBAL_PRESETS_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to save cutting presets'));
    } catch (err) {
      reject(err);
    }
  });
}

/** Serializes cutting presets to portable `.presets.json` format. */
export function serializeCuttingPresetsJson(presets: readonly CuttingPreset[]): string {
  const payload: CuttingPresetsFileFormat = {
    version: 1,
    savedAt: new Date().toISOString(),
    presets: [...presets],
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Parses `.presets.json` (array or `{ version, presets }`). */
export function parseCuttingPresetsFile(content: string): CuttingPreset[] {
  const trimmed = content.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { presets?: unknown }).presets)
      ? (parsed as { presets: unknown[] }).presets
      : [];
  return rawList.map(sanitizePreset).filter((p): p is CuttingPreset => p !== null);
}
