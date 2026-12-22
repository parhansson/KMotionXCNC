import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Moon,
  Plug,
  RotateCcw,
  Settings,
  Sun,
} from 'lucide-react';
import {
  isWebGpuSupported,
  listToolpathRenderers,
  type RendererBackendId,
} from '@kmxcnc/viewer-3d';
import { useCncRuntime } from '../../context/CncContext';
import {
  loadViewer3dPrefs,
  saveViewer3dPrefs,
  subscribeViewer3dPrefs,
} from '../../lib/ui-preferences';
import { ExternalPluginsPanel } from './ExternalPluginsModal';

export type AppSettingsTab = 'graphics' | 'plugins';

export interface AppSettingsModalProps {
  open: boolean;
  initialTab?: AppSettingsTab;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onResetLayout?: () => void;
  onClose: () => void;
}

export const AppSettingsModal: React.FC<AppSettingsModalProps> = ({
  open,
  initialTab = 'graphics',
  theme,
  onToggleTheme,
  onResetLayout,
  onClose,
}) => {
  const { pluginRegistry, builtinPlugins, discoveredExternalPlugins, externalPlugins } = useCncRuntime();
  const [tab, setTab] = useState<AppSettingsTab>(initialTab);
  const [pluginRev, setPluginRev] = useState(0);
  const webGpuSupported = isWebGpuSupported();
  const [selectedRendererId, setSelectedRendererId] = useState<RendererBackendId>(
    () => loadViewer3dPrefs().rendererId ?? (webGpuSupported ? 'native-webgpu' : 'three-webgl'),
  );

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setSelectedRendererId(
      loadViewer3dPrefs().rendererId ?? (webGpuSupported ? 'native-webgpu' : 'three-webgl'),
    );
    const unsubPlugins = pluginRegistry.subscribe(() => setPluginRev((n) => n + 1));
    const unsubPrefs = subscribeViewer3dPrefs((prefs) => {
      if (prefs.rendererId) setSelectedRendererId(prefs.rendererId);
    });
    return () => {
      unsubPlugins();
      unsubPrefs();
    };
  }, [open, initialTab, pluginRegistry, webGpuSupported]);

  const rendererCards = useMemo(() => {
    const byId = new Map<
      string,
      {
        id: RendererBackendId;
        label: string;
        shortLabel: string;
        description: string;
        backend: string;
        builtin: boolean;
      }
    >();
    for (const p of listToolpathRenderers()) {
      byId.set(p.id, {
        id: p.id,
        label: p.label,
        shortLabel: p.shortLabel,
        description: p.description,
        backend: p.backend,
        builtin: p.id === 'native-webgpu',
      });
    }
    for (const m of pluginRegistry.getRendererManifests()) {
      if (byId.has(m.id)) continue;
      byId.set(m.id, {
        id: m.id,
        label: m.label,
        shortLabel: m.shortLabel,
        description: m.description,
        backend: m.backend,
        builtin: false,
      });
    }
    return Array.from(byId.values());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pluginRegistry, pluginRev, discoveredExternalPlugins.length, externalPlugins.length]);

  const totalPluginCount = builtinPlugins.length + discoveredExternalPlugins.length + externalPlugins.length;

  if (!open) return null;

  const handleSelectRenderer = (id: RendererBackendId) => {
    setSelectedRendererId(id);
    saveViewer3dPrefs({ rendererId: id });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-default)] px-5 py-3.5">
          <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
            <Settings className="h-4 w-4 text-[var(--accent-primary)]" />
            Application Settings
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded px-2 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            ✕
          </button>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1 border-b border-[var(--border-default)] bg-[var(--bg-panel)]/60 px-5 pt-2">
          <button
            type="button"
            onClick={() => setTab('graphics')}
            className={`flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-semibold transition ${
              tab === 'graphics'
                ? 'border-[var(--accent-primary)] text-[var(--text-primary)]'
                : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Cpu className="h-3.5 w-3.5" />
            Graphics &amp; UI
          </button>
          <button
            type="button"
            onClick={() => setTab('plugins')}
            className={`flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-semibold transition ${
              tab === 'plugins'
                ? 'border-[var(--accent-primary)] text-[var(--text-primary)]'
                : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Plug className="h-3.5 w-3.5" />
            Plugins
            {totalPluginCount > 0 && (
              <span className="rounded-full bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--text-secondary)]">
                {totalPluginCount}
              </span>
            )}
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {tab === 'graphics' ? (
            <>
              {/* 3D Renderer Backend Selection */}
              <section className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                      3D Renderer Backend
                    </h3>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Applies immediately to CNC Control, CAD/CAM 3D preview, and Tool Preview.
                    </p>
                  </div>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                      webGpuSupported
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                    }`}
                  >
                    {webGpuSupported ? 'WebGPU Supported' : 'WebGPU Unavailable'}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {rendererCards.map((r) => {
                    const isSelected = selectedRendererId === r.id;
                    const disabled = r.backend === 'webgpu' && !webGpuSupported;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        disabled={disabled}
                        onClick={() => handleSelectRenderer(r.id)}
                        className={`flex flex-col items-start gap-1.5 rounded-lg border p-3 text-left transition ${
                          isSelected
                            ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10'
                            : 'border-[var(--border-default)] bg-[var(--bg-panel)] hover:border-[var(--border-strong)]'
                        } disabled:cursor-not-allowed disabled:opacity-45`}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="text-xs font-bold text-[var(--text-primary)]">
                            {r.label}
                          </span>
                          <div className="flex items-center gap-1">
                            <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                              {r.builtin ? 'Built-in' : 'Plugin'}
                            </span>
                            {isSelected && (
                              <CheckCircle2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                            )}
                          </div>
                        </div>
                        <p className="text-[11px] leading-snug text-[var(--text-muted)]">
                          {r.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Appearance & Workspace */}
              <section className="space-y-2.5 border-t border-[var(--border-subtle)] pt-4">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  Appearance &amp; Workspace
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={onToggleTheme}
                    className="btn-workshop !min-h-8 !px-3 !text-xs"
                  >
                    {theme === 'dark' ? (
                      <>
                        <Sun className="h-3.5 w-3.5 text-amber-400" />
                        Switch to Light Theme
                      </>
                    ) : (
                      <>
                        <Moon className="h-3.5 w-3.5 text-sky-400" />
                        Switch to Dark Theme
                      </>
                    )}
                  </button>
                  {onResetLayout && (
                    <button
                      type="button"
                      onClick={onResetLayout}
                      className="btn-workshop !min-h-8 !px-3 !text-xs"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Reset Workspace Layout
                    </button>
                  )}
                </div>
              </section>
            </>
          ) : (
            <ExternalPluginsPanel />
          )}
        </div>
      </div>
    </div>
  );
};
