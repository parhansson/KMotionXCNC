import { expect, it } from 'vitest';
import { searchOptions } from './LibrarySelect';

it('shows everything by default and searches words across labels and metadata', () => {
  const rows = [{ value: '1', label: 'Ø6 Carbide', keywords: 'Aluminum 6061' },
    { value: '2', label: 'Ø6 HSS', disabled: true }];
  expect(searchOptions(rows, ' CARB 6061 ')).toEqual([rows[0]]);
  expect(searchOptions(rows, 'hss')).toEqual([rows[1]]);
  expect(searchOptions(rows, '')).toEqual(rows);
});
