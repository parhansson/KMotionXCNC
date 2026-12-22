import { expect, it, vi } from 'vitest';
import { profileFromForm, profileWriter } from './ProfileLibraryTab';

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
  form.append('coolant', 'flood');
  form.append('coolant', 'mist');
  expect(profileFromForm('machine', form).data).toEqual({
    maxFeed: 1200.5, maxRpm: 8000, coolant: ['flood', 'mist'],
  });
  form.set('minRpm', '9000');
  expect(() => profileFromForm('machine', form)).toThrow();
});

it('validates diameter ranges and distinguishes material groups from grade names', () => {
  const form = new FormData();
  for (const [key, value] of Object.entries({
    name: 'Roughing', material: 'Wood', materialGroup: 'on', toolType: 'flat', cutterMaterial: 'carbide',
    minDiameter: '2', maxDiameter: '8', vc: '100', fz: '0.04', coolant: 'off', notes: ' Dry ',
  })) form.set(key, value);
  expect(profileFromForm('recommendation', form).data).toMatchObject({
    materialGroup: true, material: 'Wood', vc: 100, fz: 0.04, coolant: 'off', notes: 'Dry',
  });
  form.delete('materialGroup');
  form.set('material', 'Hardwood');
  expect(profileFromForm('recommendation', form).data).toMatchObject({ material: 'Hardwood', materialGroup: undefined });
  form.set('minDiameter', '9');
  expect(() => profileFromForm('recommendation', form)).toThrow();
});

it('coalesces rapid edits, cancels invalid drafts and serializes across reopened editors', async () => {
  vi.useFakeTimers();
  try {
    const writer = profileWriter('source');
    const obsolete = vi.fn(async () => {});
    writer.schedule(obsolete);
    writer.schedule();
    await vi.advanceTimersByTimeAsync(500);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const started = vi.fn(() => blocked);
    writer.schedule(obsolete);
    writer.schedule(started);
    await vi.advanceTimersByTimeAsync(301);
    expect(obsolete).not.toHaveBeenCalled();
    expect(started).toHaveBeenCalledOnce();
    const reopened = profileWriter('source');
    const last = vi.fn(async () => {});
    reopened.schedule(last);
    const done = reopened.flush();
    await Promise.resolve();
    expect(last).not.toHaveBeenCalled();
    release();
    await done;
    expect(last).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
