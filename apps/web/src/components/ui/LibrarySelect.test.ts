import { expect, it } from 'vitest';
import { searchOptions } from './LibrarySelect';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

it('keeps native datalists from filtering searchable choices by their saved value', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' });
  expect(files.filter(path => path.endsWith('.tsx') &&
    /<datalist\b/i.test(readFileSync(join(root, path), 'utf8')))).toEqual([]);
});

it('shows everything by default and searches words across labels and metadata', () => {
  const rows = [{ value: '1', label: 'Ø6 Carbide', keywords: 'Aluminum 6061' },
    { value: '2', label: 'Ø6 HSS', disabled: true }];
  expect(searchOptions(rows, ' CARB 6061 ')).toEqual([rows[0]]);
  expect(searchOptions(rows, 'hss')).toEqual([rows[1]]);
  expect(searchOptions(rows, '')).toEqual(rows);
});
