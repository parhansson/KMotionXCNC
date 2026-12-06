import { describe, expect, it } from 'vitest';
import {
  type IgmOp,
  IgmModalTracker,
  STANDARD_MCODE_SPECS,
  getMCodeSpec,
  getMCodeTiming,
  partitionMCodesByTiming,
} from './index';

describe('@kmxcnc/igm modals & M-code timing', () => {
  describe('STANDARD_MCODE_SPECS', () => {
    it('classifies before-motion M-codes', () => {
      for (const code of [3, 4, 6, 7, 8, 13, 14]) {
        expect(STANDARD_MCODE_SPECS[code]).toBeDefined();
        expect(STANDARD_MCODE_SPECS[code]?.timing).toBe('before');
      }
      expect(STANDARD_MCODE_SPECS[3]?.modalGroup).toBe('spindle');
      expect(STANDARD_MCODE_SPECS[8]?.modalGroup).toBe('coolant');
    });

    it('classifies during-motion M-codes', () => {
      for (const code of [62, 63, 64, 65, 67, 90, 91, 92, 126, 128, 129]) {
        expect(STANDARD_MCODE_SPECS[code]).toBeDefined();
        expect(STANDARD_MCODE_SPECS[code]?.timing).toBe('during');
      }
    });

    it('classifies after-motion M-codes', () => {
      for (const code of [0, 1, 2, 5, 9, 30, 89, 99]) {
        expect(STANDARD_MCODE_SPECS[code]).toBeDefined();
        expect(STANDARD_MCODE_SPECS[code]?.timing).toBe('after');
      }
      expect(STANDARD_MCODE_SPECS[0]?.modalGroup).toBe('program');
      expect(STANDARD_MCODE_SPECS[5]?.modalGroup).toBe('spindle');
      expect(STANDARD_MCODE_SPECS[9]?.modalGroup).toBe('coolant');
      expect(STANDARD_MCODE_SPECS[89]?.modalGroup).toBe('cycle');
      expect(STANDARD_MCODE_SPECS[99]?.modalGroup).toBe('cycle');
    });
  });

  describe('getMCodeSpec & getMCodeTiming', () => {
    it('returns standard specs and defaults unknown M-codes to before', () => {
      expect(getMCodeSpec(3)?.description).toContain('Spindle');
      expect(getMCodeSpec(105)).toBeUndefined();
      expect(getMCodeTiming(105)).toBe('before');
      expect(getMCodeTiming(105, 'rs274')).toBe('before');
      expect(getMCodeTiming(105, 'heidenhain')).toBe('before');
    });

    it('applies customTimings overrides for both standard and custom M-codes', () => {
      const custom = { 8: 'after' as const, 105: 'during' as const };

      expect(getMCodeTiming(8, 'rs274', custom)).toBe('after');
      expect(getMCodeSpec(8, custom)?.timing).toBe('after');

      expect(getMCodeTiming(105, 'rs274', custom)).toBe('during');
      expect(getMCodeSpec(105, custom)).toEqual({
        code: 105,
        timing: 'during',
        modalGroup: 'custom',
        description: 'Custom M105',
      });
    });
  });

  describe('partitionMCodesByTiming', () => {
    it('partitions M-codes into before, during, and after buckets preserving order', () => {
      const result = partitionMCodesByTiming([9, 3, 62, 8, 5, 90, 99, 101]);
      expect(result).toEqual({
        before: [3, 8, 101],
        during: [62, 90],
        after: [9, 5, 99],
      });
    });

    it('respects custom timing overrides during partitioning', () => {
      const result = partitionMCodesByTiming([3, 101, 102, 5], 'rs274', {
        101: 'after',
        102: 'during',
      });
      expect(result).toEqual({
        before: [3],
        during: [102],
        after: [101, 5],
      });
    });
  });

  describe('IgmModalTracker', () => {
    it('suppresses redundant modal M-codes (M3, M8, M5, M9, M13, M14) and updates state', () => {
      const tracker = new IgmModalTracker();

      // M3 -> active spindle CW
      expect(tracker.shouldEmitMCode(3)).toBe(true);
      expect(tracker.getState().spindle).toBe('cw');
      expect(tracker.shouldEmitMCode(3)).toBe(false);

      // M8 -> active flood coolant
      expect(tracker.shouldEmitMCode(8)).toBe(true);
      expect(tracker.getState().coolant).toBe('flood');
      expect(tracker.shouldEmitMCode(8)).toBe(false);

      // M13 (spindle CW + flood coolant) is already satisfied by M3 + M8
      expect(tracker.shouldEmitMCode(13)).toBe(false);

      // Switching spindle to CCW (M4) emits and updates state
      expect(tracker.shouldEmitMCode(4)).toBe(true);
      expect(tracker.getState().spindle).toBe('ccw');
      expect(tracker.shouldEmitMCode(4)).toBe(false);

      // M14 (CCW + flood) is already satisfied; turning coolant off (M9) makes M14 emit again
      expect(tracker.shouldEmitMCode(14)).toBe(false);
      expect(tracker.shouldEmitMCode(9)).toBe(true);
      expect(tracker.shouldEmitMCode(9)).toBe(false);
      expect(tracker.shouldEmitMCode(14)).toBe(true);
      expect(tracker.getState().coolant).toBe('flood');

      // M5 stops spindle
      expect(tracker.shouldEmitMCode(5)).toBe(true);
      expect(tracker.getState().spindle).toBe('off');
      expect(tracker.shouldEmitMCode(5)).toBe(false);

      // Non-modal / custom M-codes are never suppressed
      expect(tracker.shouldEmitMCode(0)).toBe(true);
      expect(tracker.shouldEmitMCode(0)).toBe(true);
      expect(tracker.shouldEmitMCode(6)).toBe(true);
      expect(tracker.shouldEmitMCode(62)).toBe(true);
      expect(tracker.shouldEmitMCode(101)).toBe(true);
    });

    it('suppresses redundant G42 / radius compensation while respecting tool offset changes', () => {
      const tracker = new IgmModalTracker();

      expect(tracker.trackRadiusComp('right', 1)).toBe(true);
      expect(tracker.getState().radiusComp).toBe('right');
      expect(tracker.getState().radiusCompToolOffset).toBe(1);

      // Same mode with same or omitted offset -> suppressed
      expect(tracker.shouldEmitRadiusComp('right', 1)).toBe(false);
      expect(tracker.trackRadiusComp('right')).toBe(false);

      // Different D-offset -> emitted
      expect(tracker.trackRadiusComp('right', 2)).toBe(true);
      expect(tracker.getState().radiusCompToolOffset).toBe(2);

      // Cancel comp (G40) clears offset
      expect(tracker.trackRadiusComp('none')).toBe(true);
      expect(tracker.getState().radiusComp).toBe('none');
      expect(tracker.getState().radiusCompToolOffset).toBeUndefined();
      expect(tracker.trackRadiusComp('none')).toBe(false);
    });

    it('tracks all modal groups (units, plane, distance, motion, tool length, feed, spindle, coolant, tool, retract)', () => {
      const tracker = new IgmModalTracker();

      expect(tracker.trackUnits('mm')).toBe(true);
      expect(tracker.trackUnits('mm')).toBe(false);
      expect(tracker.trackUnits('in')).toBe(true);

      expect(tracker.trackPlane('G17')).toBe(true);
      expect(tracker.trackPlane('G17')).toBe(false);
      expect(tracker.trackPlane('G18')).toBe(true);

      expect(tracker.trackDistanceMode('absolute')).toBe(true);
      expect(tracker.trackDistanceMode('absolute')).toBe(false);
      expect(tracker.trackDistanceMode('incremental')).toBe(true);

      expect(tracker.trackMotion('rapid')).toBe(true);
      expect(tracker.trackMotion('rapid')).toBe(false);
      expect(tracker.trackMotion('linear')).toBe(true);
      expect(tracker.trackMotion('arc_cw')).toBe(true);

      expect(tracker.trackToolLengthComp(true, 3)).toBe(true);
      expect(tracker.trackToolLengthComp(true, 3)).toBe(false);
      expect(tracker.trackToolLengthComp(true, 4)).toBe(true);
      expect(tracker.trackToolLengthComp(false)).toBe(true);
      expect(tracker.trackToolLengthComp(false)).toBe(false);

      expect(tracker.trackFeed(500)).toBe(true);
      expect(tracker.trackFeed(500 + 1e-12)).toBe(false);
      expect(tracker.trackFeed('#100')).toBe(true);
      expect(tracker.trackFeed('#100')).toBe(false);

      expect(tracker.trackSpindle('cw', 12000)).toBe(true);
      expect(tracker.trackSpindle('cw', 12000)).toBe(false);
      expect(tracker.trackSpindle('cw', 15000)).toBe(true);
      expect(tracker.shouldEmitMCode(3)).toBe(false);

      expect(tracker.trackCoolant('mist')).toBe(true);
      expect(tracker.shouldEmitMCode(7)).toBe(false);

      expect(tracker.trackTool(5)).toBe(true);
      expect(tracker.trackTool(5)).toBe(false);
      expect(tracker.trackTool('T_FACE')).toBe(true);

      expect(tracker.trackRetractMode('initial')).toBe(true);
      expect(tracker.trackRetractMode('initial')).toBe(false);
      expect(tracker.trackRetractMode('r_plane')).toBe(true);
    });

    it('resetForSubroutine clears volatile modals while preserving units, and reset clears everything', () => {
      const tracker = new IgmModalTracker();
      tracker.commitUnits('mm');
      tracker.commitPlane('G17');
      tracker.commitDistanceMode('absolute');
      tracker.commitMotion('linear');
      tracker.commitRadiusComp('right', 1);
      tracker.commitToolLengthComp(true, 1);
      tracker.commitFeed(600);
      tracker.commitSpindle('cw', 10000);
      tracker.commitCoolant('flood');
      tracker.commitTool(1);
      tracker.commitRetractMode('r_plane');

      tracker.resetForSubroutine();

      // Units preserved
      expect(tracker.shouldEmitUnits('mm')).toBe(false);
      // Volatile modals cleared so subroutine / post-call re-emits safely
      expect(tracker.shouldEmitPlane('G17')).toBe(true);
      expect(tracker.shouldEmitDistanceMode('absolute')).toBe(true);
      expect(tracker.shouldEmitMotion('linear')).toBe(true);
      expect(tracker.shouldEmitRadiusComp('right', 1)).toBe(true);
      expect(tracker.shouldEmitToolLengthComp(true, 1)).toBe(true);
      expect(tracker.shouldEmitFeed(600)).toBe(true);
      expect(tracker.shouldEmitSpindle('cw', 10000)).toBe(true);
      expect(tracker.shouldEmitCoolant('flood')).toBe(true);
      expect(tracker.shouldEmitTool(1)).toBe(true);
      expect(tracker.shouldEmitRetractMode('r_plane')).toBe(true);
      expect(tracker.shouldEmitMCode(3)).toBe(true);
      expect(tracker.shouldEmitMCode(8)).toBe(true);

      tracker.reset();
      expect(tracker.getState()).toEqual({});
      expect(tracker.shouldEmitUnits('mm')).toBe(true);
    });

    it('supports mCodes on arc ops and timing on m_code ops', () => {
      const arcOp: IgmOp = {
        type: 'arc',
        axes: { x: { value: { type: 'number', value: 10 } } },
        centerMode: 'offset',
        center: { x: { type: 'number', value: 5 } },
        clockwise: true,
        mCodes: [8, 9],
      };
      const mCodeOp: IgmOp = {
        type: 'm_code',
        code: 62,
        timing: 'during',
      };
      expect(arcOp.type).toBe('arc');
      expect(mCodeOp.timing).toBe('during');
    });
  });
});
