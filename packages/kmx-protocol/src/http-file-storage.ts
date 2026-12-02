import type { FileStorage } from './transport';
import type { DirEntry, DirListing } from './types';

function normalizeBaseUrl(baseUrl?: string): string {
  if (baseUrl && baseUrl.trim().length > 0) {
    return baseUrl.trim().replace(/\/+$/, '');
  }
  if (typeof globalThis.location !== 'undefined' && globalThis.location.origin) {
    return globalThis.location.origin.replace(/\/+$/, '');
  }
  return 'http://127.0.0.1:8080';
}

export interface HttpFileStorageOptions {
  baseUrl?: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Pure HTTP/REST implementation of `FileStorage` for `kmxWeb`.
 * Uses semantic machine resource endpoints (`/api/kmx/machine`, `/api/kmx/tools`,
 * `/api/kmx/kinematics`, `/api/kmx/tool-images`) so the frontend stays decoupled
 * from backend disk paths.
 */
export class HttpFileStorage implements FileStorage {
  private readonly baseUrl: string;
  private authToken: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpFileStorageOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.authToken = options.authToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  setAuthToken(token: string | undefined): void {
    this.authToken = token;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.authToken) {
      headers['Authorization'] = `Bearer ${this.authToken}`;
    }
    return headers;
  }

  // --- Low-level directory & file operations (file dialog & program upload) ---

  async listDir(path: string): Promise<DirListing> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/listDir`, {
      method: 'POST',
      headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ params: path }),
    });
    if (!res.ok) {
      throw new Error(`listDir(${path}) failed (${res.status})`);
    }
    const raw = (await res.json()) as {
      dir?: string;
      files?: Array<{ name: string; type: number }>;
      error?: string;
    };
    const files: DirEntry[] = (raw.files ?? []).map((entry) => ({
      name: entry.name,
      type: entry.type,
      isDirectory: entry.type === 4,
    }));
    return {
      dir: raw.dir ?? path,
      files,
      error: raw.error,
    };
  }

  async readFile(path: string): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/openFile`, {
      method: 'POST',
      headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ params: path }),
    });
    if (!res.ok) {
      throw new Error(`openFile(${path}) failed (${res.status})`);
    }
    return res.text();
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/openFile`, {
      method: 'POST',
      headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ params: path }),
    });
    if (!res.ok) {
      throw new Error(`openFile(${path}) failed (${res.status})`);
    }
    return res.arrayBuffer();
  }

  async writeFile(
    path: string,
    content: string | ArrayBuffer | Uint8Array | Blob,
  ): Promise<void> {
    await this.uploadFile(path, content);
  }

  async uploadFile(
    path: string,
    content: string | ArrayBuffer | Uint8Array | Blob,
  ): Promise<string> {
    const formData = new FormData();
    let blob: Blob;
    if (content instanceof Blob) {
      blob = content;
    } else if (typeof content === 'string') {
      blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    } else if (content instanceof Uint8Array) {
      blob = new Blob([content.slice().buffer], { type: 'application/octet-stream' });
    } else {
      blob = new Blob([content], { type: 'application/octet-stream' });
    }
    formData.append('file', blob, path);

    const res = await this.fetchImpl(`${this.baseUrl}/upload`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: formData,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`uploadFile(${path}) failed (${res.status}): ${text}`);
    }
    return res.text();
  }

  getResourceUrl(path: string): string {
    const clean = path.replace(/^\/+/, '');
    return `${this.baseUrl}/${clean}`;
  }

  // --- Semantic Machine Resource REST APIs (backend owns all disk paths) ---

  async getMachineConfig(): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/machine`, {
      method: 'GET',
      cache: 'no-store',
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`GET /api/kmx/machine failed (${res.status})`);
    }
    return res.text();
  }

  async putMachineConfig(jsonText: string): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/machine`, {
      method: 'PUT',
      cache: 'no-store',
      headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
      body: jsonText,
    });
    if (!res.ok) {
      throw new Error(`PUT /api/kmx/machine failed (${res.status})`);
    }
  }

  async getToolTable(): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/tools`, {
      method: 'GET',
      cache: 'no-store',
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`GET /api/kmx/tools failed (${res.status})`);
    }
    return res.text();
  }

  async putToolTable(tblText: string): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/tools`, {
      method: 'PUT',
      cache: 'no-store',
      headers: this.buildHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
      body: tblText,
    });
    if (!res.ok) {
      throw new Error(`PUT /api/kmx/tools failed (${res.status})`);
    }
  }

  async getKinematics(): Promise<string | null> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/kinematics`, {
      method: 'GET',
      cache: 'no-store',
      headers: this.buildHeaders(),
    });
    if (res.status === 204 || res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`GET /api/kmx/kinematics failed (${res.status})`);
    }
    return res.text();
  }

  async putKinematics(txt: string): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/kinematics`, {
      method: 'PUT',
      cache: 'no-store',
      headers: this.buildHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }),
      body: txt,
    });
    if (!res.ok) {
      throw new Error(`PUT /api/kmx/kinematics failed (${res.status})`);
    }
  }

  async deleteKinematics(): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/kinematics`, {
      method: 'DELETE',
      cache: 'no-store',
      headers: this.buildHeaders(),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`DELETE /api/kmx/kinematics failed (${res.status})`);
    }
  }

  async listToolImages(): Promise<string[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/kmx/tool-images`, {
      method: 'GET',
      cache: 'no-store',
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`GET /api/kmx/tool-images failed (${res.status})`);
    }
    const raw = (await res.json()) as { files?: Array<{ name: string; type: number }> };
    return (raw.files ?? []).filter((f) => f.type !== 4).map((f) => f.name);
  }

  async getToolImage(name: string): Promise<ArrayBuffer> {
    const clean = name.trim().replace(/^.*[\\/]/, '');
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/kmx/tool-images/${encodeURIComponent(clean)}`,
      {
        method: 'GET',
        cache: 'no-store',
        headers: this.buildHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(`GET /api/kmx/tool-images/${clean} failed (${res.status})`);
    }
    return res.arrayBuffer();
  }

  async putToolImage(name: string, data: ArrayBuffer | Uint8Array): Promise<void> {
    const clean = name.trim().replace(/^.*[\\/]/, '');
    const body = data instanceof Uint8Array ? data.slice().buffer : data;
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/kmx/tool-images/${encodeURIComponent(clean)}`,
      {
        method: 'PUT',
        cache: 'no-store',
        headers: this.buildHeaders({ 'Content-Type': 'application/octet-stream' }),
        body,
      },
    );
    if (!res.ok) {
      throw new Error(`PUT /api/kmx/tool-images/${clean} failed (${res.status})`);
    }
  }
}
