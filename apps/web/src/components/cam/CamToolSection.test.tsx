import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { CamToolSection } from './CamToolSection';

import type { IgmToolType } from '@kmxcnc/igm';

function render(allowedTypes?: readonly IgmToolType[], toolNumber?: number) {
  return renderToStaticMarkup(
    <CamToolSection
      toolTable={[
        { number: 1, type: 'flat', diameter: 6, length: 30 },
        { number: 2, type: 'tslot', diameter: 8, length: 30, headHeight: 3, neckDiameter: 4 },
        { number: 3, type: 'dovetail', diameter: 8, length: 30, headHeight: 3, neckDiameter: 4 },
        { number: 4, type: 'tslot', diameter: 8, length: 30 },
      ]}
      allowedTypes={allowedTypes}
      toolType="tslot"
      toolNumber={toolNumber}
      toolDiameter={8}
      defaultDiameter={6}
      onChangeDiameter={() => {}}
      onChangeType={() => {}}
      onSelectTool={() => {}}
    />,
  );
}

it('allows project heads for contours and pockets and warns about clearance', () => {
  for (const html of [render(undefined, 2), render(['flat', 'tslot', 'dovetail'], 2)]) {
    expect(html).toMatch(/<option value="2" selected="">T2 /);
    expect(html).toMatch(/<option value="3">T3 /);
    expect(html).toContain('Verify entry');
    expect(html).toContain('neck Ø4');
    expect(html).not.toContain('Auto');
  }
});

it('requires a concrete assignment and rejects missing dimensions', () => {
  expect(render()).toContain('Select a matching project tool');
  expect(render(undefined, 4)).toMatch(/<option[^>]*disabled[^>]*>T4 .*invalid dimensions/);
});

it('keeps restricted strategies unavailable for undercut tools', () => {
  const html = render(['flat', 'ball'], 2);
  expect(html).toMatch(/<option[^>]*disabled[^>]*>T2 /);
  expect(html).toMatch(/<option[^>]*disabled[^>]*>T3 /);
  expect(html).not.toMatch(/<option[^>]*disabled[^>]*>T1 /);
  expect(html).toContain('Choose another tool');
});
