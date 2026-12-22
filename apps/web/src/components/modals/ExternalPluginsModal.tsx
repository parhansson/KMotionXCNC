import React, { useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, Loader2, Plug, Plus, Trash2 } from 'lucide-react';
import {
  useCncRuntime,
  type ExternalPluginEntry,
  type ExternalPluginKind,
} from '../../context/CncContext';

export interface ExternalPluginsModalProps {
  open: boolean;
  onClose: () => void;
}

const KIND_LABELS: Record<ExternalPluginKind, string> = {
  dialect: 'Dialect',
  postProcessor: 'Postprocessor',
  generator: 'Generator',
  importer: 'Importer',
  exporter: 'Exporter',
  simulator: 'Simulator',
  kinematics: 'Kinematics',
  machiningData: 'Machining Data',
  renderer: 'Renderer',
};

type PluginSectionId = 'dialects' | 'formats' | 'generators' | 'simulators' | 'renderers' | 'machiningData' | 'other';

const SECTION_META: readonly { id: PluginSectionId; label: string }[] = [
  { id: 'dialects', label: 'Dialects' },
  { id: 'formats', label: 'Formats' },
  { id: 'generators', label: 'Generators' },
  { id: 'machiningData', label: 'Machining Data' },
  { id: 'simulators', label: 'Simulators' },
  { id: 'renderers', label: 'Renderers' },
  { id: 'other', label: 'Other' },
];

function classifyPluginSection(entry: ExternalPluginEntry): PluginSectionId {
  const kinds = entry.kinds ?? [];
  if (kinds.includes('machiningData')) return 'machiningData';
  if (kinds.includes('dialect') || kinds.includes('postProcessor')) return 'dialects';
  if (kinds.includes('importer') || kinds.includes('exporter')) return 'formats';
  if (kinds.includes('generator')) return 'generators';
  if (kinds.includes('simulator')) return 'simulators';
  if (kinds.includes('renderer')) return 'renderers';
  return 'other';
}

const PluginRow: React.FC<{
  entry: ExternalPluginEntry;
  loaded: boolean;
  onRemove?: () => void;
}> = ({ entry, loaded, onRemove }) => (
  <div className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] px-3 py-2 text-xs">
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold text-[var(--text-primary)]">
          {entry.name ?? entry.id ?? 'External Plugin'}
        </span>
        {entry.version && (
          <span className="font-mono-tabular text-[10px] text-[var(--text-muted)]">
            v{entry.version}
          </span>
        )}
        <span
          className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
            loaded
              ? 'bg-emerald-500/15 text-emerald-400'
              : 'bg-slate-500/15 text-[var(--text-muted)]'
          }`}
        >
          {loaded ? <CheckCircle2 className="h-2.5 w-2.5" /> : <Clock className="h-2.5 w-2.5" />}
          {loaded ? 'Loaded' : 'Lazy'}
        </span>
        {entry.source === 'builtin' && <span className="text-[10px] text-[var(--text-secondary)]">Built-in</span>}
        {entry.source === 'user' && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
            Custom URL
          </span>
        )}
        {(entry.kinds ?? []).map((kind) => (
          <span
            key={kind}
            className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]"
          >
            {KIND_LABELS[kind]}
          </span>
        ))}
      </div>
      {entry.description && (
        <div className="text-[11px] text-[var(--text-secondary)]">{entry.description}</div>
      )}
      <div
        className="truncate font-mono-tabular text-[10px] text-[var(--text-muted)]"
        title={entry.url}
      >
        {entry.url}
      </div>
    </div>
    {onRemove && (
      <button
        type="button"
        onClick={onRemove}
        title="Remove external plugin"
        className="shrink-0 rounded p-1.5 text-[var(--text-muted)] hover:bg-red-500/15 hover:text-red-300"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    )}
  </div>
);

export const ExternalPluginsPanel: React.FC = () => {
  const {
    pluginRegistry,
    builtinPlugins,
    discoveredExternalPlugins,
    externalPlugins,
    addExternalPluginUrl,
    removeExternalPluginUrl,
  } = useCncRuntime();
  const [urlInput, setUrlInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setRev] = useState(0);

  useEffect(() => {
    return pluginRegistry.subscribe(() => setRev((n) => n + 1));
  }, [pluginRegistry]);

  const groupedSections = useMemo(() => {
    const allEntries: ExternalPluginEntry[] = [
      ...builtinPlugins,
      ...discoveredExternalPlugins.map((e) => ({ ...e, source: 'discovered' as const })),
      ...externalPlugins.map((e) => ({ ...e, source: 'user' as const })),
    ];

    const bySection: Record<PluginSectionId, ExternalPluginEntry[]> = {
      dialects: [],
      formats: [],
      generators: [],
      machiningData: [],
      simulators: [],
      renderers: [],
      other: [],
    };

    for (const entry of allEntries) {
      bySection[classifyPluginSection(entry)].push(entry);
    }

    return SECTION_META.map((meta) => {
      const items = [...bySection[meta.id]].sort((a, b) =>
        (a.name ?? a.id ?? a.url).localeCompare(b.name ?? b.id ?? b.url),
      );
      const hasCategories = items.some((e) => (e.categories?.length ?? 0) > 0);
      const subGroups: [string | null, ExternalPluginEntry[]][] = [];
      if (hasCategories) {
        const map = new Map<string, ExternalPluginEntry[]>();
        for (const item of items) {
          const cat = item.categories?.[0] ?? 'General';
          const list = map.get(cat) ?? [];
          list.push(item);
          map.set(cat, list);
        }
        for (const [cat, list] of Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b))) {
          subGroups.push([cat, list]);
        }
      } else if (items.length > 0) {
        subGroups.push([null, items]);
      }
      return { ...meta, total: items.length, subGroups };
    }).filter((s) => s.total > 0);
  }, [builtinPlugins, discoveredExternalPlugins, externalPlugins]);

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
    <div className="flex flex-col gap-4">

        <form onSubmit={(e) => void handleAdd(e)} className="space-y-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold text-[var(--text-secondary)]">
              Add Plugin Manifest URL (<code className="font-mono-tabular">plugin.json</code>)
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

        {groupedSections.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-default)] bg-[var(--bg-panel)] p-4 text-center text-xs text-[var(--text-muted)]">
            No external plugins discovered or added yet.
          </div>
        ) : (
          <div className="space-y-4">
            {groupedSections.map((section) => (
              <div key={section.id} className="space-y-2">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                    {section.label}
                  </span>
                  <span className="font-mono-tabular text-[10px] text-[var(--text-muted)]">
                    {section.total}
                  </span>
                </div>
                <div className="space-y-2.5">
                  {section.subGroups.map(([category, items]) => (
                    <div key={category ?? '__default'} className="space-y-1.5">
                      {category && (
                        <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          {category}
                        </div>
                      )}
                      {items.map((entry) => (
                        <PluginRow
                          key={`${entry.source ?? 'discovered'}:${entry.url}`}
                          entry={entry}
                          loaded={entry.id ? pluginRegistry.isPluginLoaded(entry.id) : false}
                          onRemove={
                            entry.source === 'user'
                              ? () => removeExternalPluginUrl(entry.url)
                              : undefined
                          }
                        />
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
    </div>
  );
};

export const ExternalPluginsModal: React.FC<ExternalPluginsModalProps> = ({ open, onClose }) => {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-xl flex-col gap-4 overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
            <Plug className="h-4 w-4 text-[var(--accent-primary)]" />
            Plugins
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            ✕
          </button>
        </div>
        <ExternalPluginsPanel />
      </div>
    </div>
  );
};
