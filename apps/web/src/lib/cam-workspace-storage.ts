import {
  parseIgmProject,
  serializeIgmProject,
  type IgmDocument,
  type IgmProjectCamSettings,
  type IgmProjectFile,
} from '@kmxcnc/igm';

const DB_NAME = 'kmxcnc-workspace';
const DB_VERSION = 1;
const STORE_NAME = 'cam-sessions';
const ACTIVE_KEY = 'active';

export type CamSidebarTab = 'design' | 'pocket' | 'generators' | 'cam';
export type CamViewportMode = '2d' | '3d';

export interface CamWorkspaceUiState {
  sidebarTab?: CamSidebarTab;
  viewportMode?: CamViewportMode;
  activeLayerId?: string;
  layerMillPresetIds?: Record<string, string>;
  preserveExecutableZ?: boolean;
}

export interface CamWorkspaceSnapshotRecord {
  version: 1;
  savedAt: string;
  projectJson: string;
  ui?: CamWorkspaceUiState;
}

export interface CamWorkspaceSaveInput {
  name: string;
  document: IgmDocument;
  cam?: IgmProjectCamSettings;
  ui?: CamWorkspaceUiState;
  savedAt?: string;
}

export interface CamWorkspaceRestored {
  project: IgmProjectFile;
  savedAt: string;
  ui?: CamWorkspaceUiState;
}

const VALID_SIDEBAR_TABS = new Set<CamSidebarTab>(['design', 'pocket', 'generators', 'cam']);
const VALID_VIEWPORT_MODES = new Set<CamViewportMode>(['2d', '3d']);

function sanitizeUiState(raw: unknown): CamWorkspaceUiState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const ui: CamWorkspaceUiState = {};

  if (typeof obj.sidebarTab === 'string' && VALID_SIDEBAR_TABS.has(obj.sidebarTab as CamSidebarTab)) {
    ui.sidebarTab = obj.sidebarTab as CamSidebarTab;
  }
  if (
    typeof obj.viewportMode === 'string' &&
    VALID_VIEWPORT_MODES.has(obj.viewportMode as CamViewportMode)
  ) {
    ui.viewportMode = obj.viewportMode as CamViewportMode;
  }
  if (typeof obj.activeLayerId === 'string' && obj.activeLayerId.trim().length > 0) {
    ui.activeLayerId = obj.activeLayerId;
  }
  if (obj.layerMillPresetIds && typeof obj.layerMillPresetIds === 'object' && !Array.isArray(obj.layerMillPresetIds)) {
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.layerMillPresetIds as Record<string, unknown>)) {
      if (typeof v === 'string') cleaned[k] = v;
    }
    ui.layerMillPresetIds = cleaned;
  }
  if (typeof obj.preserveExecutableZ === 'boolean') {
    ui.preserveExecutableZ = obj.preserveExecutableZ;
  }

  return Object.keys(ui).length > 0 ? ui : undefined;
}

export function encodeCamWorkspaceSnapshot(input: CamWorkspaceSaveInput): CamWorkspaceSnapshotRecord {
  const savedAt = input.savedAt ?? new Date().toISOString();
  const projectJson = serializeIgmProject({
    name: input.name,
    savedAt,
    document: input.document,
    cam: input.cam,
  });
  return {
    version: 1,
    savedAt,
    projectJson,
    ...(input.ui ? { ui: sanitizeUiState(input.ui) } : {}),
  };
}

export function decodeCamWorkspaceSnapshot(raw: unknown): CamWorkspaceRestored | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Partial<CamWorkspaceSnapshotRecord>;
  if (rec.version !== 1 || typeof rec.projectJson !== 'string') return null;

  try {
    const project = parseIgmProject(rec.projectJson, 'autosaved-project');
    const savedAt =
      typeof rec.savedAt === 'string' && rec.savedAt.length > 0
        ? rec.savedAt
        : project.savedAt ?? new Date().toISOString();
    const ui = sanitizeUiState(rec.ui);
    return { project, savedAt, ...(ui ? { ui } : {}) };
  } catch {
    return null;
  }
}

function getIndexedDb(dbFactory?: IDBFactory): IDBFactory | null {
  if (dbFactory) return dbFactory;
  if (typeof globalThis !== 'undefined' && 'indexedDB' in globalThis && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return null;
}

function openWorkspaceDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open workspace IndexedDB'));
  });
}

export async function saveCamWorkspaceSnapshot(
  input: CamWorkspaceSaveInput,
  dbFactory?: IDBFactory,
): Promise<string | null> {
  const idb = getIndexedDb(dbFactory);
  if (!idb) return null;

  const record = encodeCamWorkspaceSnapshot(input);
  let db: IDBDatabase | null = null;
  try {
    db = await openWorkspaceDb(idb);
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record, ACTIVE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to write autosave snapshot'));
      tx.onabort = () => reject(tx.error ?? new Error('Autosave transaction aborted'));
    });
    return record.savedAt;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function loadCamWorkspaceSnapshot(
  dbFactory?: IDBFactory,
): Promise<CamWorkspaceRestored | null> {
  const idb = getIndexedDb(dbFactory);
  if (!idb) return null;

  let db: IDBDatabase | null = null;
  try {
    db = await openWorkspaceDb(idb);
    const raw = await new Promise<unknown>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(ACTIVE_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed to read autosave snapshot'));
    });
    return decodeCamWorkspaceSnapshot(raw);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function clearCamWorkspaceSnapshot(dbFactory?: IDBFactory): Promise<void> {
  const idb = getIndexedDb(dbFactory);
  if (!idb) return;

  let db: IDBDatabase | null = null;
  try {
    db = await openWorkspaceDb(idb);
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(ACTIVE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to clear autosave snapshot'));
    });
  } catch {
    // Ignore cleanup errors
  } finally {
    db?.close();
  }
}
