import React, { useMemo, useState } from 'react';
import {
  Box,
  BoxSelect,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  Layers,
  Plus,
  Spline as SplineIcon,
  Trash2,
} from 'lucide-react';
import type {
  IgmDocument,
  IgmExtrudedFixture,
  IgmGroupObject,
  IgmLayer,
  IgmSegment,
} from '@kmxcnc/igm';
import {
  buildLayerHierarchy,
  getGroupSegmentIds,
  type LayerHierarchy,
  type ParametricShapeTreeEntry,
} from '@kmxcnc/cad-editor';
import { NumberInput } from '../ui/NumberInput';

const INITIAL_SEGMENT_RENDER_CAP = 50;
const LOOSE_GROUP_THRESHOLD = 8;

export interface CadGeometryTreeProps {
  document: IgmDocument;
  activeLayerId: string;
  selectedIds: ReadonlySet<string>;
  onSelectLayer: (layerId: string) => void;
  onSelectIds: (ids: Set<string>) => void;
  onAddLayer: () => void;
  onToggleLayerVisibility: (layerId: string) => void;
  onRenameLayer: (layerId: string, name: string) => void;
  onSetLayerElevation?: (layerId: string, elevationZ: number | undefined) => void;
  onToggleLayerRole?: (layerId: string) => void;
  onSetLayerExtrudedFixture?: (
    layerId: string,
    heightMm: number | null,
  ) => void;
  onDeleteLayer: (layerId: string) => void;
  onRenameGroup: (layerId: string, oldShapeId: string, newShapeId: string) => void;
  onDeleteShapeObject: (shapeId: string) => void;
  onDeleteSegments: (segmentIds: Set<string>) => void;
}

type ParametricShapeEntry = ParametricShapeTreeEntry;
type LayerBreakdown = LayerHierarchy;

function fmtMm(v: number): string {
  const rounded = Math.round(v * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatSegmentLabel(seg: IgmSegment): { badge: string; label: string; colorClass: string } {
  if (seg.type === 'line') {
    const len = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
    if (seg.cornerFeature?.kind === 'chamfer') {
      return {
        badge: 'CHF',
        label: `Chamfer ${fmtMm(seg.cornerFeature.size)}`,
        colorClass: 'text-amber-300',
      };
    }
    return {
      badge: 'L',
      label: `Line ${fmtMm(len)} mm`,
      colorClass: 'text-[var(--text-secondary)]',
    };
  }
  if (seg.type === 'arc') {
    const r = Math.hypot(seg.start.x - seg.center.x, seg.start.y - seg.center.y);
    if (seg.cornerFeature?.kind === 'fillet') {
      return {
        badge: 'RND',
        label: `Fillet R${fmtMm(seg.cornerFeature.radius)}`,
        colorClass: 'text-amber-300',
      };
    }
    const isCircle = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y) < 1e-4;
    if (isCircle) {
      return {
        badge: '◯',
        label: `Circle Ø${fmtMm(r * 2)}`,
        colorClass: 'text-sky-300',
      };
    }
    return {
      badge: '◠',
      label: `Arc R${fmtMm(r)}`,
      colorClass: 'text-sky-300',
    };
  }
  if (seg.type === 'point') {
    const suffix = seg.label ? ` · ${seg.label}` : seg.diameter ? ` · Ø${fmtMm(seg.diameter)}` : '';
    return {
      badge: '•',
      label: `Point (${fmtMm(seg.start.x)}, ${fmtMm(seg.start.y)})${suffix}`,
      colorClass: 'text-amber-300',
    };
  }
  if (seg.type === 'bezier') {
    const chord = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
    return {
      badge: 'B',
      label: `Bézier (${fmtMm(chord)} mm)`,
      colorClass: 'text-violet-300',
    };
  }
  return {
    badge: 'S',
    label: `Spline (${seg.closed ? 'closed, ' : ''}${seg.controlPoints.length} pts)`,
    colorClass: 'text-fuchsia-300',
  };
}

function summarizeGroupTypes(segments: IgmSegment[]): string {
  if (segments.length === 0) return '0';
  const types = new Set(segments.map((s) => s.type));
  if (types.size === 1) {
    const only = segments[0]!.type;
    const plural =
      only === 'line'
        ? 'lines'
        : only === 'arc'
          ? 'arcs'
          : only === 'bezier'
            ? 'Béziers'
            : 'splines';
    return `${segments.length} ${segments.length === 1 ? plural.slice(0, -1) : plural}`;
  }
  return `${segments.length} segs`;
}

function buildLayerBreakdown(layer: IgmLayer): LayerBreakdown {
  return buildLayerHierarchy(layer);
}

export const CadGeometryTree: React.FC<CadGeometryTreeProps> = ({
  document,
  activeLayerId,
  selectedIds,
  onSelectLayer,
  onSelectIds,
  onAddLayer,
  onToggleLayerVisibility,
  onRenameLayer,
  onSetLayerElevation,
  onToggleLayerRole,
  onSetLayerExtrudedFixture,
  onDeleteLayer,
  onRenameGroup,
  onDeleteShapeObject,
  onDeleteSegments,
}) => {
  // Track user-toggled collapse state for layers (default: expanded if <= 4 layers)
  const [collapsedLayers, setCollapsedLayers] = useState<Set<string>>(() => new Set());
  // Track expanded child nodes (groups, parametric shapes, loose-geometry folders) — collapsed by default
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => new Set());
  // Track which large segment lists have been uncapped via "Show all"
  const [uncappedNodes, setUncappedNodes] = useState<Set<string>>(() => new Set());

  // Inline rename state (either a layer or a shapeId group)
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');
  // Inline Z elevation edit state per layer
  const [editingZLayerId, setEditingZLayerId] = useState<string | null>(null);
  const [editingZValue, setEditingZValue] = useState('');
  // Inline 3D Fixture extrusion editor per layer
  const [editingFixtureLayerId, setEditingFixtureLayerId] = useState<string | null>(null);

  const extrudedFixtureByLayer = useMemo(() => {
    const map = new Map<string, IgmExtrudedFixture>();
    for (const fx of document.fixtures ?? []) {
      if (fx.kind === 'extrude' && fx.enabled !== false) {
        map.set(fx.layerId, fx);
      }
    }
    return map;
  }, [document.fixtures]);

  const breakdowns = useMemo(() => {
    const map = new Map<string, LayerBreakdown>();
    for (const layer of document.layers) {
      map.set(layer.id, buildLayerBreakdown(layer));
    }
    return map;
  }, [document.layers]);

  const toggleLayerExpanded = (layerId: string) => {
    setCollapsedLayers((prev) => {
      const next = new Set(prev);
      if (next.has(layerId)) next.delete(layerId);
      else next.add(layerId);
      return next;
    });
  };

  const toggleNodeExpanded = (nodeKey: string) => {
    setExpandedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(nodeKey)) next.delete(nodeKey);
      else next.add(nodeKey);
      return next;
    });
  };

  const applySelection = (ids: string[], additive: boolean, layerId: string) => {
    onSelectLayer(layerId);
    if (!additive) {
      onSelectIds(new Set(ids));
      return;
    }
    const next = new Set(selectedIds);
    const allAlreadySelected = ids.length > 0 && ids.every((id) => next.has(id));
    if (allAlreadySelected) {
      for (const id of ids) next.delete(id);
    } else {
      for (const id of ids) next.add(id);
    }
    onSelectIds(next);
  };

  const startRename = (key: string, currentName: string) => {
    setEditingKey(key);
    setEditingValue(currentName);
  };

  const commitRename = (onCommit: (value: string) => void) => {
    const trimmed = editingValue.trim();
    setEditingKey(null);
    if (trimmed) onCommit(trimmed);
  };

  const renderSegmentList = (segments: IgmSegment[], layerId: string, nodeKey: string) => {
    const isUncapped = uncappedNodes.has(nodeKey);
    const visible =
      isUncapped || segments.length <= INITIAL_SEGMENT_RENDER_CAP
        ? segments
        : segments.slice(0, INITIAL_SEGMENT_RENDER_CAP);
    const remaining = segments.length - visible.length;

    return (
      <div className="space-y-0.5">
        {visible.map((seg, idx) => {
          const segId = seg.id;
          const isSelected = Boolean(segId && selectedIds.has(segId));
          const info = formatSegmentLabel(seg);
          return (
            <div
              key={segId ?? `${nodeKey}-${idx}`}
              className={`group flex items-center justify-between gap-1 rounded px-1.5 py-0.5 text-[11px] ${
                isSelected
                  ? 'bg-[var(--accent-primary)]/20 text-[var(--text-primary)] ring-1 ring-[var(--accent-primary)]/40'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <button
                type="button"
                disabled={!segId}
                onClick={(e) => {
                  if (!segId) return;
                  applySelection([segId], e.shiftKey || e.metaKey || e.ctrlKey, layerId);
                }}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <span
                  className={`inline-flex w-6 shrink-0 items-center justify-center rounded bg-[var(--bg-input)] px-1 py-px font-mono text-[9px] font-bold ${info.colorClass}`}
                >
                  {info.badge}
                </span>
                <span className="truncate">{info.label}</span>
              </button>
              {segId && (
                <button
                  type="button"
                  onClick={() => onDeleteSegments(new Set([segId]))}
                  title="Delete segment"
                  className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 text-[var(--text-muted)] hover:text-red-400"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              )}
            </div>
          );
        })}
        {remaining > 0 && (
          <button
            type="button"
            onClick={() =>
              setUncappedNodes((prev) => {
                const next = new Set(prev);
                next.add(nodeKey);
                return next;
              })
            }
            className="w-full rounded px-2 py-1 text-left text-[10px] font-medium text-[var(--accent-cyan)] hover:bg-[var(--bg-hover)]"
          >
            Show all {segments.length} segments (+{remaining} more)…
          </button>
        )}
      </div>
    );
  };

  const renderShapeNode = (entry: ParametricShapeEntry, layerId: string) => {
    const { shape, segments, ids } = entry;
    const nodeKey = `shape:${layerId}:${shape.id}`;
    const nodeExpanded = expandedNodes.has(nodeKey);
    const isAllSelected = ids.length > 0 && ids.every((id) => selectedIds.has(id));
    const isPartialSelected = !isAllSelected && ids.some((id) => selectedIds.has(id));

    return (
      <div key={shape.id} className="space-y-0.5">
        <div
          className={`group flex items-center justify-between gap-1 rounded px-1 py-0.5 text-[11px] ${
            isAllSelected
              ? 'bg-cyan-500/15 text-cyan-200 ring-1 ring-cyan-500/40'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <button
            type="button"
            onClick={() => segments.length > 0 && toggleNodeExpanded(nodeKey)}
            className={`shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)] ${
              segments.length > 0 ? '' : 'invisible'
            }`}
          >
            {nodeExpanded ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
          </button>
          <button
            type="button"
            onClick={(e) =>
              applySelection(ids, e.shiftKey || e.metaKey || e.ctrlKey, layerId)
            }
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <Box className="h-3 w-3 shrink-0 text-cyan-400" />
            <span className="truncate">{shape.name}</span>
          </button>
          {!nodeExpanded && isPartialSelected && (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-cyan-400" />
          )}
          <button
            type="button"
            onClick={() => onDeleteShapeObject(shape.id)}
            title="Delete shape"
            className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 text-[var(--text-muted)] hover:text-red-400"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
        {nodeExpanded && segments.length > 0 && (
          <div className="ml-3.5 border-l border-[var(--border-subtle)] pl-1.5">
            {renderSegmentList(segments, layerId, nodeKey)}
          </div>
        )}
      </div>
    );
  };

  const renderGroupNode = (
    group: IgmGroupObject,
    layer: IgmLayer,
    breakdown: LayerBreakdown,
  ): React.ReactNode => {
    const nodeKey = `igm-group:${layer.id}:${group.id}`;
    const editKey = `rename-group:${layer.id}:${group.id}`;
    const nodeExpanded = expandedNodes.has(nodeKey);
    const allIds = getGroupSegmentIds(layer, group.id);
    const isAllSelected = allIds.length > 0 && allIds.every((id) => selectedIds.has(id));
    const isPartialSelected = !isAllSelected && allIds.some((id) => selectedIds.has(id));

    const childGroups = breakdown.childGroupsByParent.get(group.id) ?? [];
    const childShapes = breakdown.shapesByGroup.get(group.id) ?? [];
    const childSegs = breakdown.looseSegsByGroup.get(group.id) ?? [];
    const childItemCount = childGroups.length + childShapes.length + childSegs.length;

    return (
      <div key={group.id} className="space-y-0.5">
        <div
          className={`group flex items-center justify-between gap-1 rounded px-1 py-0.5 text-[11px] ${
            isAllSelected
              ? 'bg-amber-500/15 text-amber-200 ring-1 ring-amber-500/40'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <button
            type="button"
            onClick={() => childItemCount > 0 && toggleNodeExpanded(nodeKey)}
            className={`shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)] ${
              childItemCount > 0 ? '' : 'invisible'
            }`}
            title={nodeExpanded ? 'Collapse group' : 'Expand group contents'}
          >
            {nodeExpanded ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
          </button>

          {editingKey === editKey ? (
            <input
              autoFocus
              value={editingValue}
              onChange={(e) => setEditingValue(e.target.value)}
              onBlur={() => commitRename((v) => onRenameGroup(layer.id, group.id, v))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  commitRename((v) => onRenameGroup(layer.id, group.id, v));
                }
                if (e.key === 'Escape') setEditingKey(null);
              }}
              className="min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-input)] px-1 py-0 text-[11px] text-[var(--text-primary)] outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={(e) =>
                applySelection(allIds, e.shiftKey || e.metaKey || e.ctrlKey, layer.id)
              }
              onDoubleClick={() => startRename(editKey, group.name)}
              title="Click to select group · Double-click to rename"
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              <Folder className="h-3 w-3 shrink-0 text-amber-400" />
              <span className="truncate">{group.name}</span>
            </button>
          )}

          {!nodeExpanded && isPartialSelected && (
            <span
              title="Contains selected geometry"
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
            />
          )}

          <span className="shrink-0 font-mono-tabular text-[10px] text-[var(--text-muted)]">
            {childItemCount} {childItemCount === 1 ? 'item' : 'items'}
          </span>

          <button
            type="button"
            onClick={() => onDeleteSegments(new Set(allIds))}
            title="Delete group"
            className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 text-[var(--text-muted)] hover:text-red-400"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>

        {nodeExpanded && childItemCount > 0 && (
          <div className="ml-3.5 space-y-0.5 border-l border-[var(--border-subtle)] pl-1.5">
            {childGroups.map((cg) => renderGroupNode(cg, layer, breakdown))}
            {childShapes.map((entry) => renderShapeNode(entry, layer.id))}
            {childSegs.length > 0 && renderSegmentList(childSegs, layer.id, nodeKey)}
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
          <Layers className="h-3.5 w-3.5 text-[var(--accent-cyan)]" />
          Geometry ({document.layers.length})
        </span>
        <button
          type="button"
          onClick={onAddLayer}
          title="Add new CAD layer"
          className="btn-workshop !min-h-6 !px-1.5 !text-[11px]"
        >
          <Plus className="h-3 w-3" />
          Layer
        </button>
      </div>

      <div className="max-h-[42vh] space-y-1 overflow-y-auto pr-0.5">
        {document.layers.map((layer) => {
          const isActive = layer.id === activeLayerId;
          const isExpanded = !collapsedLayers.has(layer.id);
          const breakdown = breakdowns.get(layer.id)!;
          const hasChildren =
            breakdown.rootGroups.length > 0 ||
            breakdown.rootShapes.length > 0 ||
            breakdown.legacyGroups.length > 0 ||
            breakdown.looseSegments.length > 0;
          const hasSelectedChild = breakdown.allIds.some((id) => selectedIds.has(id));
          const layerEditKey = `layer:${layer.id}`;
          const looseNodeKey = `loose:${layer.id}`;
          const looseExpanded = expandedNodes.has(looseNodeKey);

          return (
            <div key={layer.id} className="space-y-0.5">
              {/* Level 1: Layer */}
              <div
                className={`group flex items-center justify-between gap-1 rounded px-1 py-1 text-xs ${
                  isActive
                    ? 'bg-[var(--accent-primary)]/15 ring-1 ring-[var(--accent-primary)]/40'
                    : 'hover:bg-[var(--bg-hover)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => hasChildren && toggleLayerExpanded(layer.id)}
                  className={`shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)] ${
                    hasChildren ? '' : 'invisible'
                  }`}
                  title={isExpanded ? 'Collapse layer' : 'Expand layer'}
                >
                  {isExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => onToggleLayerVisibility(layer.id)}
                  title={layer.visible ? 'Hide layer' : 'Show layer'}
                  className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {layer.visible ? (
                    <Eye className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <EyeOff className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  )}
                </button>

                {layer.color && (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: layer.color }}
                  />
                )}

                {editingKey === layerEditKey ? (
                  <input
                    autoFocus
                    value={editingValue}
                    onChange={(e) => setEditingValue(e.target.value)}
                    onBlur={() => commitRename((v) => onRenameLayer(layer.id, v))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename((v) => onRenameLayer(layer.id, v));
                      if (e.key === 'Escape') setEditingKey(null);
                    }}
                    className="min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-input)] px-1 py-0 text-xs text-[var(--text-primary)] outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => onSelectLayer(layer.id)}
                    onDoubleClick={() => startRename(layerEditKey, layer.name || layer.id)}
                    title="Click to set active layer · Double-click to rename"
                    className={`min-w-0 flex-1 truncate text-left ${
                      layer.visible
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] line-through'
                    } ${isActive ? 'font-bold' : ''}`}
                  >
                    {layer.name || layer.id}
                  </button>
                )}

                {!isExpanded && hasSelectedChild && (
                  <span
                    title="Contains selected geometry"
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]"
                  />
                )}

                {/* Reference / Construction layer role badge */}
                {onToggleLayerRole && (
                  <button
                    type="button"
                    onClick={() => onToggleLayerRole(layer.id)}
                    title={
                      layer.role === 'reference'
                        ? 'Reference / Construction layer (never machined) — click to make machinable Geometry'
                        : 'Machinable Geometry layer — click to mark as Reference / Construction'
                    }
                    className={`shrink-0 rounded px-1 py-0.5 font-mono-tabular text-[9px] uppercase transition ${
                      layer.role === 'reference'
                        ? 'bg-slate-500/25 text-slate-300 ring-1 ring-slate-400/40'
                        : 'opacity-0 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] group-hover:opacity-100'
                    }`}
                  >
                    {layer.role === 'reference' ? 'REF' : 'GEO'}
                  </button>
                )}

                {/* Optional 2.5D Layer Elevation Z */}
                {onSetLayerElevation &&
                  (editingZLayerId === layer.id ? (
                    <input
                      autoFocus
                      type="number"
                      step="any"
                      value={editingZValue}
                      onChange={(e) => setEditingZValue(e.target.value)}
                      onBlur={() => {
                        const trimmed = editingZValue.trim();
                        const parsed = trimmed === '' ? undefined : Number(trimmed);
                        setEditingZLayerId(null);
                        if (parsed === undefined || Number.isFinite(parsed)) {
                          onSetLayerElevation(layer.id, parsed);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const trimmed = editingZValue.trim();
                          const parsed = trimmed === '' ? undefined : Number(trimmed);
                          setEditingZLayerId(null);
                          if (parsed === undefined || Number.isFinite(parsed)) {
                            onSetLayerElevation(layer.id, parsed);
                          }
                        }
                        if (e.key === 'Escape') setEditingZLayerId(null);
                      }}
                      className="w-12 shrink-0 rounded border border-[var(--accent-primary)] bg-[var(--bg-input)] px-1 py-0 font-mono-tabular text-[10px] text-[var(--text-primary)] outline-none"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingZLayerId(layer.id);
                        setEditingZValue(
                          layer.elevationZ !== undefined ? String(layer.elevationZ) : '',
                        );
                      }}
                      title="2.5D reference elevation Z (mm) — click to set/clear (used as default CAM Top Z & 3D preview height)"
                      className={`shrink-0 rounded px-1 py-0.5 font-mono-tabular text-[9px] transition ${
                        layer.elevationZ !== undefined
                          ? 'bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-500/30'
                          : 'opacity-0 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] group-hover:opacity-100'
                      }`}
                    >
                      Z{layer.elevationZ !== undefined ? fmtMm(layer.elevationZ) : '0'}
                    </button>
                  ))}

                {/* Explicit 3D Fixture extrusion toggle (extrudes closed 2D contours from layer elevationZ by heightMm) */}
                {onSetLayerExtrudedFixture && (() => {
                  const extFx = extrudedFixtureByLayer.get(layer.id);
                  const h = extFx?.heightMm ?? (extFx ? (extFx.maxZ ?? 12) - (extFx.minZ ?? 0) : 12);
                  const baseZ = layer.elevationZ ?? 0;
                  const zLo = Math.min(baseZ, baseZ + h);
                  const zHi = Math.max(baseZ, baseZ + h);
                  return (
                    <button
                      type="button"
                      onClick={() => {
                        if (extFx) {
                          setEditingFixtureLayerId((cur) => (cur === layer.id ? null : layer.id));
                        } else {
                          onSetLayerExtrudedFixture(layer.id, 12);
                          setEditingFixtureLayerId(layer.id);
                        }
                      }}
                      title={
                        extFx
                          ? `Extruded 3D Fixture (Height ${h >= 0 ? '+' : ''}${fmtMm(h)} mm from layer Z${fmtMm(baseZ)} → Z ${fmtMm(zLo)}..${fmtMm(zHi)} mm) — click to edit height or remove`
                          : 'Extrude closed 2D contours on this layer into a 3D collision Fixture starting at layer Z'
                      }
                      className={`shrink-0 rounded px-1 py-0.5 font-mono-tabular text-[9px] uppercase transition ${
                        extFx
                          ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-400/50'
                          : layer.role === 'reference'
                            ? 'text-amber-300/70 hover:bg-amber-500/15 hover:text-amber-200'
                            : 'opacity-0 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-amber-300 group-hover:opacity-100'
                      }`}
                    >
                      {extFx ? `FIX ${h >= 0 ? '+' : ''}${fmtMm(h)}` : 'FIX'}
                    </button>
                  );
                })()}

                <span className="shrink-0 font-mono-tabular text-[10px] text-[var(--text-muted)]">
                  {layer.segments.length}
                </span>

                {breakdown.allIds.length > 0 && (
                  <button
                    type="button"
                    onClick={(e) =>
                      applySelection(
                        breakdown.allIds,
                        e.shiftKey || e.metaKey || e.ctrlKey,
                        layer.id,
                      )
                    }
                    title="Select all geometry in this layer"
                    className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 text-[var(--text-muted)] hover:text-[var(--accent-primary)]"
                  >
                    <BoxSelect className="h-3 w-3" />
                  </button>
                )}

                {document.layers.length > 1 && (
                  <button
                    type="button"
                    onClick={() => onDeleteLayer(layer.id)}
                    title="Delete CAD layer"
                    className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 text-[var(--text-muted)] hover:text-red-400"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                )}
              </div>

              {/* Inline 3D Fixture Extrude Height bar (anchored to layer elevationZ) */}
              {onSetLayerExtrudedFixture &&
                editingFixtureLayerId === layer.id &&
                (() => {
                  const extFx = extrudedFixtureByLayer.get(layer.id);
                  if (!extFx) return null;
                  const h = extFx.heightMm ?? (extFx.maxZ ?? 12) - (extFx.minZ ?? 0);
                  const baseZ = layer.elevationZ ?? 0;
                  const zLo = Math.min(baseZ, baseZ + h);
                  const zHi = Math.max(baseZ, baseZ + h);
                  return (
                    <div className="mb-1 ml-5 flex flex-wrap items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px]">
                      <span className="font-semibold text-amber-300">Extrude H:</span>
                      <NumberInput
                        step="any"
                        value={h}
                        onChange={(v) => onSetLayerExtrudedFixture(layer.id, v)}
                        title="Extrusion height from layer Z (positive = up, negative = down)"
                        className="w-14 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5 font-mono-tabular text-[10px] text-[var(--text-primary)]"
                      />
                      <span className="font-mono-tabular text-[9px] text-[var(--text-muted)]">
                        mm (Z {fmtMm(zLo)}..{fmtMm(zHi)})
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          onSetLayerExtrudedFixture(layer.id, null);
                          setEditingFixtureLayerId(null);
                        }}
                        className="ml-auto rounded border border-red-500/40 bg-red-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-red-300 hover:bg-red-500/25"
                        title="Remove 3D fixture extrusion from this layer"
                      >
                        Remove
                      </button>
                    </div>
                  );
                })()}

              {/* Level 2: Children of expanded layer */}
              {isExpanded && hasChildren && (
                <div className="ml-3.5 space-y-0.5 border-l border-[var(--border-subtle)] pl-2">
                  {/* Hierarchical Groups (IgmGroupObject) */}
                  {breakdown.rootGroups.map((grp) => renderGroupNode(grp, layer, breakdown))}

                  {/* Root-level Parametric Shapes */}
                  {breakdown.rootShapes.map((entry) => renderShapeNode(entry, layer.id))}

                  {/* Legacy shapeId Groups */}
                  {breakdown.legacyGroups.map((grp) => {
                    const nodeKey = `group:${layer.id}:${grp.shapeId}`;
                    const editKey = `rename-group:${layer.id}:${grp.shapeId}`;
                    const nodeExpanded = expandedNodes.has(nodeKey);
                    const isAllSelected =
                      grp.ids.length > 0 && grp.ids.every((id) => selectedIds.has(id));
                    const isPartialSelected =
                      !isAllSelected && grp.ids.some((id) => selectedIds.has(id));

                    return (
                      <div key={grp.shapeId} className="space-y-0.5">
                        <div
                          className={`group flex items-center justify-between gap-1 rounded px-1 py-0.5 text-[11px] ${
                            isAllSelected
                              ? 'bg-amber-500/15 text-amber-200 ring-1 ring-amber-500/40'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => toggleNodeExpanded(nodeKey)}
                            className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            title={nodeExpanded ? 'Collapse group' : 'Expand group segments'}
                          >
                            {nodeExpanded ? (
                              <ChevronDown className="h-3 w-3" />
                            ) : (
                              <ChevronRight className="h-3 w-3" />
                            )}
                          </button>

                          {editingKey === editKey ? (
                            <input
                              autoFocus
                              value={editingValue}
                              onChange={(e) => setEditingValue(e.target.value)}
                              onBlur={() =>
                                commitRename((v) => onRenameGroup(layer.id, grp.shapeId, v))
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  commitRename((v) => onRenameGroup(layer.id, grp.shapeId, v));
                                }
                                if (e.key === 'Escape') setEditingKey(null);
                              }}
                              className="min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-input)] px-1 py-0 text-[11px] text-[var(--text-primary)] outline-none"
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={(e) =>
                                applySelection(
                                  grp.ids,
                                  e.shiftKey || e.metaKey || e.ctrlKey,
                                  layer.id,
                                )
                              }
                              onDoubleClick={() => startRename(editKey, grp.shapeId)}
                              title="Click to select group · Double-click to rename"
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                            >
                              <Folder className="h-3 w-3 shrink-0 text-amber-400" />
                              <span className="truncate">{grp.shapeId}</span>
                            </button>
                          )}

                          {!nodeExpanded && isPartialSelected && (
                            <span
                              title="Contains selected segment"
                              className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                            />
                          )}

                          <span className="shrink-0 font-mono-tabular text-[10px] text-[var(--text-muted)]">
                            {summarizeGroupTypes(grp.segments)}
                          </span>

                          <button
                            type="button"
                            onClick={() => onDeleteSegments(new Set(grp.ids))}
                            title="Delete group"
                            className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 text-[var(--text-muted)] hover:text-red-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>

                        {nodeExpanded && (
                          <div className="ml-3.5 border-l border-[var(--border-subtle)] pl-1.5">
                            {renderSegmentList(grp.segments, layer.id, nodeKey)}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Loose (ungrouped) segments */}
                  {breakdown.looseSegments.length > 0 &&
                    (breakdown.looseSegments.length <= LOOSE_GROUP_THRESHOLD ? (
                      renderSegmentList(breakdown.looseSegments, layer.id, looseNodeKey)
                    ) : (
                      <div className="space-y-0.5">
                        {(() => {
                          const looseIds = breakdown.looseSegments
                            .map((s) => s.id)
                            .filter((id): id is string => Boolean(id));
                          const isAllSelected =
                            looseIds.length > 0 && looseIds.every((id) => selectedIds.has(id));
                          const isPartialSelected =
                            !isAllSelected && looseIds.some((id) => selectedIds.has(id));
                          return (
                            <>
                              <div
                                className={`group flex items-center justify-between gap-1 rounded px-1 py-0.5 text-[11px] ${
                                  isAllSelected
                                    ? 'bg-[var(--accent-primary)]/15 text-[var(--text-primary)] ring-1 ring-[var(--accent-primary)]/40'
                                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() => toggleNodeExpanded(looseNodeKey)}
                                  className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                >
                                  {looseExpanded ? (
                                    <ChevronDown className="h-3 w-3" />
                                  ) : (
                                    <ChevronRight className="h-3 w-3" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) =>
                                    applySelection(
                                      looseIds,
                                      e.shiftKey || e.metaKey || e.ctrlKey,
                                      layer.id,
                                    )
                                  }
                                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                                >
                                  <SplineIcon className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                                  <span className="truncate italic">Loose geometry</span>
                                </button>
                                {!looseExpanded && isPartialSelected && (
                                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]" />
                                )}
                                <span className="shrink-0 font-mono-tabular text-[10px] text-[var(--text-muted)]">
                                  {breakdown.looseSegments.length}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => onDeleteSegments(new Set(looseIds))}
                                  title="Delete all loose segments in layer"
                                  className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 text-[var(--text-muted)] hover:text-red-400"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                              {looseExpanded && (
                                <div className="ml-3.5 border-l border-[var(--border-subtle)] pl-1.5">
                                  {renderSegmentList(
                                    breakdown.looseSegments,
                                    layer.id,
                                    looseNodeKey,
                                  )}
                                </div>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

    </section>
  );
};
