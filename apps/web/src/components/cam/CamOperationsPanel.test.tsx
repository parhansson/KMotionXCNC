import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { createEmptyDocument, type CamOperationKind, type CamOperationParams } from '@kmxcnc/igm';
import { CamOperationsPanel } from './CamOperationsPanel';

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
      jobDefaults={{ clearanceZ: 5, cutZ: -1, passCount: 1, feedRate: 300, plungeFeedRate: 100 }}
      onSelectOp={noop} onAddOperation={noop} onUpdateOperation={noop} onMoveOperation={noop}
      onDuplicateOperation={noop} onDeleteOperation={noop} onApplyPresetToOp={noop}
      onSavePresetFromOp={noop} onDeletePreset={noop} onAssignSelectionAsTarget={noop}
    />,
  );
  expect(html).toContain(headings[kind]);
  expect(html).toContain('Test warning');
  expect(html.includes('T7 · flat')).toBe(kind !== 'move');
});
