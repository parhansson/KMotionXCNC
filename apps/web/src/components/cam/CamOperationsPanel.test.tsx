import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { createEmptyDocument, type CamOperationKind, type CamOperationParams } from '@kmxcnc/igm';
import { CamOperationsPanel } from './CamOperationsPanel';
import { cuttingPresetSchema } from '@kmxcnc/cam-engine';
import { CamFeedsSection, type CamFeedsSectionProps } from './CamToolSection';

const examples: CamOperationParams = {
  move: { waypoints: [] },
  contour: {},
  drill: { depth: 4 },
  pocket: { depth: 4, toolDiameter: 6 },
  helix: { centerX: 0, centerY: 0, radius: 5, clockwise: false, startAngleDeg: 0,
    sweepDeg: 810, startZ: 2, endZ: -2.5, clearanceZ: 5, feed: 250 },
  surface3d: { strategy: 'parallel', toolShape: 'ball', toolDiameter: 6,
    stepOverMm: 1, stepDownMm: 1, sampleStepMm: 1, angleDeg: 0, finishAllowanceMm: 0 },
};

const headings: Record<CamOperationKind, string> = {
  move: 'Waypoints', contour: 'Contour Strategy', pocket: 'Pocket Strategy',
  drill: 'Drill Cycle', helix: 'Absolute CAM coordinates', surface3d: '3D Strategy',
};

const noop = () => {};
it.each(Object.keys(examples) as CamOperationKind[])('renders the %s editor with shared controls', kind => {
  const html = renderToStaticMarkup(
    <CamOperationsPanel
      doc={createEmptyDocument(false)}
      operations={[{ id: 'op', kind, name: 'Test', enabled: true, [kind]: examples[kind],
        target: { type: 'segments', segmentIds: [] } }]}
      selectedOpId="op" selectedSegmentIds={new Set()} warningsByOpId={{ op: ['Test warning'] }}
      toolTable={[{ number: 7, type: 'flat', diameter: 6, length: 30 }]} millPresets={[]}
      jobDefaults={{ setup: { toolNumber: 7 }, clearanceZ: 5, cutZ: -1, passCount: 1, feedRate: 300, plungeFeedRate: 100 }}
      onSelectOp={noop} onAddOperation={noop} onUpdateOperation={noop} onMoveOperation={noop}
      onDuplicateOperation={noop} onDeleteOperation={noop} onApplyPresetToOp={noop}
      onSavePresetFromOp={noop} onDeletePreset={noop} onAssignSelectionAsTarget={noop}
    />,
  );
  expect(html).toContain(headings[kind]);
  expect(html).toContain('Test warning');
  if (kind === 'pocket') expect(html).toContain('Use job tool T7');
  expect(html.includes('T7 · flat')).toBe(kind !== 'move');
  expect(html.match(/Feeds &amp; Speeds/g) ?? []).toHaveLength(kind === 'move' ? 0 : 1);
  expect(html.match(/>Feed \(mm\/min\)/g) ?? []).toHaveLength(['move', 'drill'].includes(kind) ? 0 : 1);
  expect(html.includes('Plunge (mm/min)')).toBe(kind !== 'move');
  expect(html.includes('Spindle RPM')).toBe(kind !== 'move');
  expect(html.includes('Coolant')).toBe(kind !== 'move');
  expect(html.includes('Apply cutting recipe')).toBe(kind !== 'move');
});

const controls: CamFeedsSectionProps = {
  op: { id: 'op', kind: 'contour', name: 'Test', enabled: true, contour: {},
    target: { type: 'segments', segmentIds: [] } },
  jobDefaults: { clearanceZ: 5, cutZ: -1, passCount: 1, feedRate: 300, plungeFeedRate: 100 },
  millPresets: [],
  onApplyPresetToOp: noop, onSavePresetFromOp: noop, onDeletePreset: noop, onUpdateOperation: noop,
};

it('shows resolved values and offers reset only for overrides', () => {
  const html = renderToStaticMarkup(
    <CamFeedsSection {...controls} op={{ ...controls.op, cutting: {
      overrides: { feedRate: 475 }, snapshot: { feedRate: 400, plungeFeedRate: 85 }, coolant: 'mist',
    } }} />,
  );
  expect(html).toContain('value="475"');
  expect(html).toContain('value="85"');
  expect(html).toContain('>override<');
  expect(html).toContain('>preset<');
  expect(html).toContain('>default<');
  expect(html).toContain('Reset Feed');
  expect(html).toContain('Reset Coolant');
  expect(html).not.toContain('Reset Plunge');
  expect(html).not.toContain('Reset Spindle');
  const inherited = renderToStaticMarkup(<CamFeedsSection {...controls} />);
  expect(inherited).toContain('>job<');
  expect(inherited).toContain('value="300"');
});

it('keeps laser preset details and custom preset actions', () => {
  const preset = { material: 'Wood', feedRate: 500 };
  const html = renderToStaticMarkup(
    <CamFeedsSection {...controls} postProcessType="laser" op={{ ...controls.op, presetId: 'custom-cut' }}
      millPresets={[
        cuttingPresetSchema.parse({ ...preset, id: 'mill', name: 'Mill only' }),
        cuttingPresetSchema.parse({ ...preset, id: 'custom-cut', name: 'Cut', processType: 'laser',
          laserPpi: 250, laserPowerPct: 60, passes: 2 }),
      ]} />,
  );
  expect(html).toContain('Cut · P250 Q60% · F500 · 2p');
  expect(html).not.toContain('Mill only');
  expect(html).toContain('Save current settings');
  expect(html).toContain('Delete selected custom preset');
});
