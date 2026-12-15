import React, { useState } from 'react';
import { AlertCircle, Loader2, Plug, Plus, Trash2 } from 'lucide-react';
import { useCncRuntime } from '../../context/CncContext';

export interface ExternalPluginsModalProps {
  open: boolean;
  onClose: () => void;
}

export const ExternalPluginsModal: React.FC<ExternalPluginsModalProps> = ({ open, onClose }) => {
  const { externalPlugins, addExternalPluginUrl, removeExternalPluginUrl } = useCncRuntime();
  const [urlInput, setUrlInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    try {
      await addExternalPluginUrl(trimmed);
      setUrlInput('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg space-y-4 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
            <Plug className="h-4 w-4 text-[var(--accent-primary)]" />
            External Plugins
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            ✕
          </button>
        </div>

        <form onSubmit={(e) => void handleAdd(e)} className="space-y-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold text-[var(--text-secondary)]">
              Plugin Manifest URL (<code className="font-mono-tabular">plugin.json</code>)
            </span>
            <div className="flex gap-2">
              <input
                type="text"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="https://user.github.io/repo/plugins/my-plugin/plugin.json"
                className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono-tabular text-xs"
              />
              <button
                type="submit"
                disabled={loading || !urlInput.trim()}
                className="btn-workshop !min-h-8 shrink-0 !bg-[var(--accent-primary)] !px-3 !text-xs !font-bold !text-slate-950 !border-transparent disabled:opacity-45"
              >
                {loading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                Add &amp; Load
              </button>
            </div>
          </label>
          <p className="text-[11px] text-[var(--text-muted)]">
            Supports local LAN paths (<code className="font-mono-tabular">/plugins/.../plugin.json</code>),
            GitHub Pages, and jsDelivr CDN. Avoid{' '}
            <code className="font-mono-tabular">raw.githubusercontent.com</code> (served as{' '}
            <code className="font-mono-tabular">text/plain</code>).
          </p>
        </form>

        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <span className="break-all">{error}</span>
          </div>
        )}

        <div className="space-y-2">
          <div className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            User-Added External Plugins ({externalPlugins.length})
          </div>
          {externalPlugins.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-default)] bg-[var(--bg-panel)] p-4 text-center text-xs text-[var(--text-muted)]">
              No custom external plugin URLs added yet. Built-in and locally discovered plugins under{' '}
              <code className="font-mono-tabular">plugins/index.json</code> are loaded automatically.
            </div>
          ) : (
            <div className="space-y-1.5">
              {externalPlugins.map((entry) => (
                <div
                  key={entry.url}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-[var(--text-primary)]">
                      {entry.name ?? entry.id ?? 'External Plugin'}
                    </div>
                    <div className="truncate font-mono-tabular text-[10px] text-[var(--text-muted)]" title={entry.url}>
                      {entry.url}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeExternalPluginUrl(entry.url)}
                    title="Remove external plugin"
                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-red-500/15 hover:text-red-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
