import { expect, it, vi } from 'vitest';
import { profileFromForm } from './ProfileLibraryTab';

vi.mock('../../context/CncContext', () => ({}));

it('retains identity on edit but gives a duplicate its own identity', () => {
  const form = new FormData();
  form.set('name', ' Birch ');
  form.set('group', 'Wood');
  form.set('grade', '');
  const original = { id: 'birch', revision: '7', name: 'Old', data: { group: 'Wood' } };
  expect(profileFromForm('material', form, original)).toEqual({ ...original, name: 'Birch' });
  expect(profileFromForm('material', form).id).not.toBe(original.id);
  form.set('group', ' ');
  expect(() => profileFromForm('material', form)).toThrow();
});

it('preserves multiple coolant modes, optional machine limits and validates RPM range', () => {
  const form = new FormData();
  form.set('name', 'Router');
  form.set('maxFeed', '1200.5');
  form.set('maxRpm', '8000');
  form.append('coolant', 'off');
  form.append('coolant', 'mist');
  expect(profileFromForm('machine', form).data).toEqual({
    maxFeed: 1200.5, maxRpm: 8000, coolant: ['off', 'mist'],
  });
  form.set('minRpm', '9000');
  expect(() => profileFromForm('machine', form)).toThrow();
});
