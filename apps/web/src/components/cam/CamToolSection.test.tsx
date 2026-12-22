import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { CamToolSection } from './CamToolSection';

it('disables undercut tools even on unrestricted contours and flags stale assignments', () => {
  const html = renderToStaticMarkup(
    <CamToolSection
      toolTable={[
        { number: 1, type: 'flat', diameter: 6, length: 30 },
        { number: 2, type: 'tslot', diameter: 8, length: 30, headHeight: 3, neckDiameter: 4 },
        { number: 3, type: 'dovetail', diameter: 8, length: 30, headHeight: 3, neckDiameter: 4 },
      ]}
      toolType="flat"
      toolNumber={2}
      toolDiameter={8}
      defaultDiameter={6}
      onChangeDiameter={() => {}}
      onChangeType={() => {}}
      onSelectTool={() => {}}
    />,
  );
  expect(html).toMatch(/<option[^>]*disabled[^>]*>T2 /);
  expect(html).toMatch(/<option[^>]*disabled[^>]*>T3 /);
  expect(html).not.toMatch(/<option[^>]*disabled[^>]*>T1 /);
  expect(html).toContain('Choose another tool');
});
