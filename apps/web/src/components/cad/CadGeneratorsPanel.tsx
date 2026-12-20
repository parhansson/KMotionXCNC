import React, { useEffect, useMemo, useState } from 'react';
import { Crosshair, PlusCircle, Sparkles, X } from 'lucide-react';
import {
  getDefaultParams,
  type ParamField,
  type PluginGenerator,
} from '@kmxcnc/plugin-sdk';
import { igmToSvg, type IgmDocument } from '@kmxcnc/igm';
import { useCncRuntime } from '../../context/CncContext';
import { NumberInput } from '../ui/NumberInput';

export interface CadGeneratorsPanelProps {
  /** Optional generator list; defaults to all generators registered in pluginRegistry. */
  generators?: readonly PluginGenerator[];
  /** Controlled generator ID (synced with toolbar menu). */
  selectedGeneratorId?: string;
  onSelectGeneratorId?: (id: string) => void;
  /** Optional insert offset picked from the 2D canvas. */
  pickedOffset?: { x: number; y: number; seq: number } | null;
  /** Live preview callback for rendering a ghost overlay on the 2D canvas. */
  onPreviewChange?: (doc: IgmDocument | null, offset: { x: number; y: number }) => void;
  /** Optional close handler when shown as a contextual tool panel. */
  onClose?: () => void;
  onInsertDocument: (
    doc: IgmDocument,
    label: string,
    offset: { x: number; y: number },
  ) => void;
}

export const CadGeneratorsPanel: React.FC<CadGeneratorsPanelProps> = ({
  generators: propGenerators,
  selectedGeneratorId,
  onSelectGeneratorId,
  pickedOffset,
  onPreviewChange,
  onClose,
  onInsertDocument,
}) => {
  const { pluginRegistry } = useCncRuntime();
  const generators = useMemo<readonly PluginGenerator[]>(
    () => propGenerators ?? pluginRegistry.getGenerators(),
    [propGenerators, pluginRegistry],
  );
  const [internalSelectedId, setInternalSelectedId] = useState<string>(
    selectedGeneratorId ?? generators[0]?.id ?? '',
  );
  const selectedId = selectedGeneratorId ?? internalSelectedId;
  const setSelectedId = (next: string) => {
    setInternalSelectedId(next);
    onSelectGeneratorId?.(next);
  };
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0);

  useEffect(() => {
    if (!pickedOffset) return;
    setOffsetX(Number(pickedOffset.x.toFixed(3)));
    setOffsetY(Number(pickedOffset.y.toFixed(3)));
  }, [pickedOffset]);

  const [paramsByGen, setParamsByGen] = useState<
    Record<string, Record<string, number | string | boolean>>
  >(() => {
    const map: Record<string, Record<string, number | string | boolean>> = {};
    for (const g of generators) {
      map[g.id] = getDefaultParams(g.params);
    }
    return map;
  });

  const activeGen = generators.find((g) => g.id === selectedId) ?? generators[0];
  const activeParams = (activeGen ? paramsByGen[activeGen.id] : undefined) ?? {};

  const { generated, error } = useMemo(() => {
    if (!activeGen) return { generated: null, error: null as string | null };
    try {
      const res = activeGen.generate(activeParams);
      if (res instanceof Promise) return { generated: null, error: null };
      return { generated: res, error: null };
    } catch (err) {
      return {
        generated: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [activeGen, activeParams]);

  const updateField = (field: ParamField, value: number | string | boolean) => {
    if (!activeGen) return;
    setParamsByGen((prev) => ({
      ...prev,
      [activeGen.id]: {
        ...(prev[activeGen.id] ?? {}),
        [field.name]: value,
      },
    }));
  };

  const previewIgm = generated?.igm ?? null;
  const previewSvg = useMemo(
    () => (previewIgm ? igmToSvg(previewIgm, { padding: 4 }) : null),
    [previewIgm],
  );

  useEffect(() => {
    onPreviewChange?.(previewIgm, { x: offsetX, y: offsetY });
  }, [previewIgm, offsetX, offsetY, onPreviewChange]);

  useEffect(() => {
    return () => {
      onPreviewChange?.(null, { x: 0, y: 0 });
    };
  }, [onPreviewChange]);

  const handleInsert = () => {
    if (!activeGen || !previewIgm) return;
    onInsertDocument(previewIgm, activeGen.name, { x: offsetX, y: offsetY });
  };

  if (!activeGen) {
    return (
      <div className="p-3 text-xs text-[var(--text-muted)]">
        No parametric generators registered.
      </div>
    );
  }

  const sortedFields = [...activeGen.params]
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
    .filter((field) => {
      if (!field.visibleWhen) return true;
      const depField = activeGen.params.find((p) => p.name === field.visibleWhen!.field);
      const depVal = activeParams[field.visibleWhen.field] ?? depField?.defaultValue;
      return field.visibleWhen.values.includes(depVal as string | number | boolean);
    });

  return (
    <section className="space-y-3 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--bg-panel)] p-3 text-xs shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
          <Sparkles className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          {onClose ? activeGen.name : 'Parametric Generators'}
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            title="Close Generator tool (Esc)"
            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {onClose && (
        <div className="flex items-center gap-1.5 rounded bg-[var(--bg-surface)] px-2 py-1 text-[10px] text-[var(--text-muted)]">
          <Crosshair className="h-3 w-3 shrink-0 text-[var(--accent-cyan)]" />
          <span>Click on 2D canvas to set Insert X/Y (with snap)</span>
        </div>
      )}

      {/* Generator pills */}
      <div className="flex flex-wrap gap-1">
        {generators.map((g) => (
          <button
            key={g.id}
            type="button"
            onClick={() => setSelectedId(g.id)}
            className={`rounded px-2 py-1 text-[11px] font-semibold transition ${
              g.id === activeGen.id
                ? 'bg-[var(--accent-primary)] text-slate-950'
                : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            {g.name}
          </button>
        ))}
      </div>

      {activeGen.description && (
        <p className="text-[11px] text-[var(--text-muted)]">{activeGen.description}</p>
      )}

      {/* Compact SVG Preview */}
      {previewSvg && (
        <div
          className="flex max-h-36 items-center justify-center overflow-hidden rounded border border-[var(--border-subtle)] bg-white p-2 [&_svg]:max-h-32 [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: previewSvg }}
        />
      )}

      {error && <div className="text-[11px] text-red-400">{error}</div>}
      {generated?.warnings && generated.warnings.length > 0 && (
        <div className="space-y-0.5 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-300">
          {generated.warnings.map((w, idx) => (
            <div key={idx}>⚠ {w}</div>
          ))}
        </div>
      )}

      {/* Parameter Form */}
      <div className="grid grid-cols-2 gap-2">
        {sortedFields.map((field) => {
          const val = activeParams[field.name] ?? field.defaultValue;
          if (field.type === 'boolean') {
            return (
              <label
                key={field.name}
                className="col-span-2 flex cursor-pointer items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1"
              >
                <span className="text-[11px] text-[var(--text-secondary)]">{field.label}</span>
                <input
                  type="checkbox"
                  checked={Boolean(val)}
                  onChange={(e) => updateField(field, e.target.checked)}
                  className="accent-amber-500"
                />
              </label>
            );
          }
          if (field.type === 'select' && field.options) {
            return (
              <label key={field.name} className="col-span-2 flex flex-col gap-1">
                <span className="text-[11px] text-[var(--text-secondary)]">{field.label}</span>
                <select
                  value={String(val)}
                  onChange={(e) => updateField(field, e.target.value)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs text-[var(--text-primary)]"
                >
                  {field.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            );
          }
          return (
            <label
              key={field.name}
              className={`flex flex-col gap-1 ${field.type === 'string' ? 'col-span-2' : ''}`}
            >
              <span className="text-[11px] text-[var(--text-secondary)]">
                {field.label}
                {field.unit ? ` (${field.unit})` : ''}
              </span>
              {field.type === 'number' ? (
                <NumberInput
                  min={field.min}
                  max={field.max}
                  step={field.step ?? 'any'}
                  value={typeof val === 'number' ? val : Number(val)}
                  onChange={(v) => updateField(field, v)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                />
              ) : (
                <input
                  type="text"
                  value={String(val)}
                  onChange={(e) => updateField(field, e.target.value)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                />
              )}
            </label>
          );
        })}

        {/* Insertion offset */}
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Insert X (mm)</span>
          <NumberInput
            step="any"
            value={offsetX}
            onChange={setOffsetX}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Insert Y (mm)</span>
          <NumberInput
            step="any"
            value={offsetY}
            onChange={setOffsetY}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
      </div>

      <button
        type="button"
        disabled={!generated}
        onClick={handleInsert}
        className="btn-workshop w-full !min-h-8 !bg-[var(--accent-primary)] !text-slate-950 !border-transparent font-bold hover:opacity-90 disabled:opacity-40"
      >
        <PlusCircle className="h-4 w-4" />
        Insert {activeGen.name} into IGM
      </button>
    </section>
  );
};
