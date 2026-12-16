import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CB_USER,
  MockFileStorage,
  MockTransport,
  createEmptyKmxStatus,
} from '@kmxcnc/kmx-protocol';
import {
  CncController,
  COORDINATE_SYSTEM_PRESETS,
  canExecute,
  computeMachineBoundsMm,
  controllerAxesToMm,
  createKeyboardAdapter,
  deriveMachineState,
  detectProgramDialect,
  formatAxisValue,
  formatCoord,
  fromDisplayUnit,
  inchesToMm,
  mmToInches,
  parseMachineConfig,
  parseToolTable,
  parseUiLayout,
  resolveCoordinateSystem,
  serializeToolTable,
  type MachineState,
} from './index';

describe('units (canonical mm <-> in via decimal.js-light)', () => {
  it('converts mm <-> inches without floating point drift', () => {
    expect(inchesToMm(1)).toBe(25.4);
    expect(mmToInches(25.4)).toBe(1);
    expect(inchesToMm(mmToInches(100))).toBe(100);
    expect(mmToInches(254)).toBe(10);
    expect(fromDisplayUnit('2.5', 'in')).toBe(63.5);
  });

  it('converts linear axes to mm while keeping rotary A/B/C in degrees', () => {
    const mm = controllerAxesToMm({
      X: 1,
      Y: 2,
      Z: -0.5,
      A: 90,
      B: 45,
      C: 180,
      U: 1,
      V: 0,
    });
    expect(mm.X).toBe(25.4);
    expect(mm.Y).toBe(50.8);
    expect(mm.Z).toBe(-12.7);
    expect(mm.A).toBe(90);
    expect(mm.B).toBe(45);
    expect(mm.C).toBe(180);
    expect(mm.U).toBe(25.4);
  });

  it('formats coordinates cleanly for mm, in, and deg', () => {
    expect(formatCoord(25.4, 'mm')).toBe('25.400');
    expect(formatCoord(25.4, 'in')).toBe('1.0000');
    expect(formatAxisValue('A', 45.5, 'in')).toBe('45.500');
    expect(formatAxisValue('X', 25.4, 'in')).toBe('1.0000');
  });
});

describe('CNC FSM safety rules', () => {
  const connectedStates: MachineState[] = [
    'idle',
    'running',
    'halted',
    'feedhold',
    'estop',
    'simulating',
  ];

  it('always allows estop and feedHold when connected', () => {
    for (const state of connectedStates) {
      expect(canExecute(state, 'estop')).toBe(true);
      expect(canExecute(state, 'feedHold')).toBe(true);
    }
  });

  it('blocks jog, zeroing, MDI, and saving machine.json while running or simulating', () => {
    for (const state of ['running', 'simulating'] as const) {
      expect(canExecute(state, 'jog')).toBe(false);
      expect(canExecute(state, 'stepJog')).toBe(false);
      expect(canExecute(state, 'zeroAxis')).toBe(false);
      expect(canExecute(state, 'zeroAll')).toBe(false);
      expect(canExecute(state, 'mdi')).toBe(false);
      expect(canExecute(state, 'saveMachineJson')).toBe(false);
      expect(canExecute(state, 'halt')).toBe(true);
    }
  });

  it('locks all motion commands when disconnected or offline', () => {
    for (const state of ['disconnected', 'offline'] as const) {
      expect(canExecute(state, 'cycleStart')).toBe(false);
      expect(canExecute(state, 'jog')).toBe(false);
      expect(canExecute(state, 'mdi')).toBe(false);
      expect(canExecute(state, 'estop')).toBe(false);
    }
    // Offline preview mode still permits editing/saving machine.json & G-code
    expect(canExecute('offline', 'saveMachineJson')).toBe(true);
    expect(canExecute('offline', 'saveGcode')).toBe(true);
    expect(canExecute('disconnected', 'saveMachineJson')).toBe(false);
  });

  it('derives machine state accurately from transport status', () => {
    const status = createEmptyKmxStatus();
    status.connected = true;
    expect(
      deriveMachineState({ connectionState: 'disconnected', status, previousState: 'idle' }),
    ).toBe('disconnected');

    expect(
      deriveMachineState({ connectionState: 'connected', status, previousState: 'disconnected' }),
    ).toBe('idle');

    status.interpreting = true;
    expect(
      deriveMachineState({ connectionState: 'connected', status, previousState: 'idle' }),
    ).toBe('running');

    status.simulate = true;
    expect(
      deriveMachineState({ connectionState: 'connected', status, previousState: 'running' }),
    ).toBe('simulating');

    status.mainStatus.stopImmediateState = 1;
    expect(
      deriveMachineState({ connectionState: 'connected', status, previousState: 'simulating' }),
    ).toBe('feedhold');

    expect(
      deriveMachineState({
        connectionState: 'connected',
        status,
        previousState: 'feedhold',
        estopLatched: true,
      }),
    ).toBe('estop');
  });
});

describe('Zod schemas (machine.json & ui-layout.json)', () => {
  it('parses real laser and minirouter machine.json fixtures', () => {
    const fixturesDir = path.resolve(__dirname, '__fixtures__');
    const laserRaw = JSON.parse(
      fs.readFileSync(path.join(fixturesDir, 'laser-machine.json'), 'utf8'),
    );
    const laser = parseMachineConfig(laserRaw);
    expect(laser.name).toBe('laser');
    expect(laser.dimX).toBeCloseTo(11.811023622, 6);
    expect(laser.axes).toHaveLength(6);
    expect(laser.axes[0]?.countsPerUnit).toBe(2540);
    expect(laser.userActions[2]?.action).toBe(4); // coerced from string "4"

    const routerRaw = JSON.parse(
      fs.readFileSync(path.join(fixturesDir, 'minirouter-machine.json'), 'utf8'),
    );
    const router = parseMachineConfig(routerRaw);
    expect(router.name).toBe('Minirouter');
    expect(router.extendedActions[0]?.action).toBe(0); // coerced from string "0"
  });

  it('supports extended 8-axis MOTION_PARAMS and UI layout config', () => {
    const extended = parseMachineConfig({
      name: '8-Axis Mill',
      dimX: 20,
      dimY: 15,
      dimZ: 8,
      defaultUnit: 'mm',
      uiProfile: '8axis',
      enabledPlugins: ['kflop', 'generators'],
      ThirdOrderTP: true,
      axes: [
        { name: 'X', countsPerUnit: 2540, softLimitNeg: 0, softLimitPos: 20, maxJerk: 500 },
        { name: 'Y', countsPerUnit: 2540 },
        { name: 'Z', countsPerUnit: 4064 },
        { name: 'A', degrees: true, radius: 2.5 },
        { name: 'B', degrees: true },
        { name: 'C', degrees: true },
        { name: 'U', countsPerUnit: 1000 },
        { name: 'V', countsPerUnit: 1000 },
      ],
      tplanner: {
        breakangle: 5,
        cornertolerance: 0.003,
        lookahead: 3,
        collineartolerance: 0.0005,
        facetangle: 0.5,
        thirdOrderTP: true,
      },
    });
    expect(extended.axes).toHaveLength(8);
    expect(extended.axes[3]?.degrees).toBe(true);
    expect(extended.axes[3]?.radius).toBe(2.5);
    expect(extended.uiProfile).toBe('8axis');

    const layout = parseUiLayout({
      profileId: 'touch-big-jog',
      theme: 'dark',
      density: 'touch',
      visibleAxes: ['X', 'Y', 'Z', 'A'],
    });
    expect(layout.profileId).toBe('touch-big-jog');
    expect(layout.density).toBe('touch');
  });
});

describe('CncController deadman jog, callbacks, DRO & keyboard adapter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes deadman jog every 150ms and guarantees jog(axis, 0) on stop and disconnect', async () => {
    vi.useFakeTimers();
    const storage = new MockFileStorage();
    const transport = new MockTransport({ storage, tickIntervalMs: 0 });
    const jogSpy = vi.spyOn(transport, 'jog');
    const controller = new CncController({ transport, storage, jogHeartbeatMs: 150 });

    await controller.connect();
    await controller.startJog('X', 3000);
    expect(jogSpy).toHaveBeenCalledWith(0, 3000);

    // Advance 460ms -> initial call + 3 heartbeats
    await vi.advanceTimersByTimeAsync(460);
    expect(jogSpy.mock.calls.filter(([a, s]) => a === 0 && s === 3000).length).toBeGreaterThanOrEqual(4);

    // Release guarantees jog(0, 0) and stops further heartbeats
    await controller.stopJog('X');
    expect(jogSpy).toHaveBeenLastCalledWith(0, 0);
    const countAfterStop = jogSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(jogSpy.mock.calls.length).toBe(countAfterStop);

    // Starting jog then disconnecting also guarantees jog(axis, 0)
    await controller.startJog('Y', -2000);
    await controller.disconnect();
    expect(jogSpy).toHaveBeenLastCalledWith(1, 0);
    expect(controller.store.getState().machineState).toBe('disconnected');

    controller.dispose();
  });

  it('queues blocking interpreter callbacks and sends CB_ACK on acknowledge', async () => {
    const storage = new MockFileStorage();
    const transport = new MockTransport({ storage, tickIntervalMs: 0 });
    const controller = new CncController({ transport, storage });
    await controller.connect();

    const id = transport.triggerCallback({
      type: CB_USER,
      block: true,
      message: 'Insert 6mm endmill?',
    });
    expect(controller.store.getState().pendingCallback?.id).toBe(id);

    controller.acknowledgePendingCallback(0);
    expect(controller.store.getState().pendingCallback).toBeNull();
    expect(transport.getLastAck()).toEqual({ id, returnValue: 0 });

    controller.dispose();
  });

  it('handles work offsets (zeroAxis / setFixture) and keyboard adapter', async () => {
    const storage = new MockFileStorage();
    const transport = new MockTransport({ storage, tickIntervalMs: 0 });
    const controller = new CncController({ transport, storage });
    await controller.connect();

    // Move machine to X=25.4mm via MDI
    await controller.sendMdi('G21 G90 G0 X25.4 Y10');
    expect(controller.store.getState().dro.machinePos.X).toBeCloseTo(25.4, 3);

    // Zero X in G54
    await controller.zeroAxis('X');
    expect(controller.store.getState().dro.workPos.X).toBeCloseTo(0, 3);

    // Switch to G55 -> workPos reflects G55 offset (0) so workPos.X = 25.4
    await controller.setFixture('G55');
    expect(controller.store.getState().dro.fixture).toBe('G55');
    expect(controller.store.getState().dro.workPos.X).toBeCloseTo(25.4, 3);

    // Keyboard adapter triggers jog on ArrowRight and stops on keyup
    const listeners = new Map<string, Set<EventListener>>();
    const mockTarget = {
      addEventListener(type: string, fn: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
    };

    const jogSpy = vi.spyOn(transport, 'jog');
    const detach = createKeyboardAdapter(controller, {
      target: mockTarget as unknown as Window,
      slowSpeed: 1500,
      fastSpeed: 4500,
    });

    const emit = (type: string, event: Record<string, unknown>) => {
      for (const fn of listeners.get(type) ?? []) {
        fn(event as unknown as Event);
      }
    };

    emit('keydown', { key: 'ArrowRight', code: 'ArrowRight', shiftKey: true, repeat: false, target: null, preventDefault: () => {} });
    await Promise.resolve();
    expect(jogSpy).toHaveBeenCalledWith(0, 4500);

    emit('keyup', { key: 'ArrowRight', code: 'ArrowRight', target: null });
    await Promise.resolve();
    expect(jogSpy).toHaveBeenLastCalledWith(0, 0);

    detach();
    controller.dispose();
  });
});

describe('parseToolTable (KMotionX Default.tbl)', () => {
  it('parses real KMotionX Default.tbl fixture', () => {
    const fixturesDir = path.resolve(__dirname, '__fixtures__');
    const routerTbl = fs.readFileSync(path.join(fixturesDir, 'Default.tbl'), 'utf8');
    const routerTools = parseToolTable(routerTbl);
    expect(routerTools).toHaveLength(4);
    expect(routerTools[0]).toMatchObject({
      number: 1,
      id: 1001,
      type: 'flat',
      diameter: 6.35, // 0.25 in -> 6.35 mm
      length: 0,
    });
    expect(routerTools[2]).toMatchObject({
      number: 3,
      id: 1003,
      type: 'flat',
      diameter: 12.7, // 0.5 in -> 12.7 mm
      length: 76.2, // 3.0 in -> 76.2 mm
      shapeFile: 'EndMill-z.wrl',
    });
    expect(routerTools[3]).toMatchObject({
      number: 7,
      id: 2000,
      type: 'flat',
      diameter: 0,
      length: 0,
      xOffset: 25.4,
      yOffset: 50.8,
      name: 'Front NPTF Lathe tool',
      shapeFile: 'NPTF Front.wrl',
    });
  });

  it('infers IgmToolType from comments and respects mm units', () => {
    const tbl = [
      'SLOT ID LENGTH DIAMETER XOFFSET YOFFSET COMMENT IMAGE',
      '1 1001 50 6 0 0 "6mm Ball Nose" "ball6.stl"',
      '2 1002 45 8 0 0 "8mm Bullnose R1" ""',
      '3 1003 40 12 0 0 "90deg V-Bit" "vbit.wrl"',
      '4 1004 35 10 0 0 "Vbit Chamfer" ""',
      '5 1005 60 5 0 0 "5mm HSS Drill" ""',
      '6 1006 10 0.2 0 0 "CO2 Laser Spot" ""',
      '7 1007 55 10 "Plain Flat Endmill" "flat.wrl"',
    ].join('\n');

    const tools = parseToolTable(tbl, 'mm');
    expect(tools.map((t) => t.type)).toEqual([
      'ball',
      'bullnose',
      'vbit',
      'vbit',
      'drill',
      'laser',
      'flat',
    ]);
    expect(tools[0]?.diameter).toBe(6);
    expect(tools[0]?.length).toBe(50);
    expect(tools[0]?.shapeFile).toBe('ball6.stl');
    expect(tools[6]?.name).toBe('Plain Flat Endmill');
    expect(tools[6]?.shapeFile).toBe('flat.wrl');
  });

  it('round-trips Default.tbl via serializeToolTable without losing offsets or wear counters', () => {
    const sample = [
      'SLOT    ID        LENGTH         DIAMETER        XOFFSET        YOFFSET        FEEDTIME        FEEDDIST   COMMENT     IMAGE',
      '',
      '  1   1001        0.000000        0.250000        0.000000        0.000000           430.4            56.2 "1/4 Flat Endmill" ""',
      '  7   2000        3.000000        0.500000        1.000000        2.000000            12.5             4.2 "Ball Endmill" "EndMill-z.wrl"',
    ].join('\n');

    const parsed = parseToolTable(sample, 'in');
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.feedTime).toBeCloseTo(430.4, 3);
    expect(parsed[0]?.feedDist).toBeCloseTo(56.2, 3);
    expect(parsed[1]?.id).toBe(2000);
    expect(parsed[1]?.xOffset).toBeCloseTo(25.4, 3);
    expect(parsed[1]?.yOffset).toBeCloseTo(50.8, 3);

    const serialized = serializeToolTable(parsed, 'in');
    const reparsed = parseToolTable(serialized, 'in');
    expect(reparsed).toHaveLength(2);
    expect(reparsed[0]?.diameter).toBeCloseTo(parsed[0]!.diameter, 4);
    expect(reparsed[0]?.feedTime).toBeCloseTo(430.4, 1);
    expect(reparsed[0]?.feedDist).toBeCloseTo(56.2, 1);
    expect(reparsed[1]?.id).toBe(2000);
    expect(reparsed[1]?.type).toBe('ball');
    expect(reparsed[1]?.xOffset).toBeCloseTo(25.4, 3);
    expect(reparsed[1]?.yOffset).toBeCloseTo(50.8, 3);
    expect(reparsed[1]?.shapeFile).toBe('EndMill-z.wrl');
  });

  it('round-trips laser tools with laserPpi and laserPowerPct in Default.tbl COMMENT column', () => {
    const serialized = serializeToolTable(
      [
        {
          number: 10,
          type: 'laser',
          diameter: 0.15,
          length: 50,
          name: 'Laser Cut 3mm Plywood',
          laserPpi: 1000,
          laserPowerPct: 80,
        },
      ],
      'mm',
    );
    expect(serialized).toContain('"Laser Cut 3mm Plywood [P1000 Q80]"');
    const reparsed = parseToolTable(serialized, 'mm');
    expect(reparsed).toHaveLength(1);
    expect(reparsed[0]?.type).toBe('laser');
    expect(reparsed[0]?.name).toBe('Laser Cut 3mm Plywood');
    expect(reparsed[0]?.laserPpi).toBe(1000);
    expect(reparsed[0]?.laserPowerPct).toBe(80);
  });
});

describe('Program dialect detection & Heidenhain shadow .h.ngc execution', () => {
  it('detects Heidenhain (.h / .H) vs RS274 G-code dialects', () => {
    expect(detectProgramDialect('gcode/part.h')).toBe('heidenhain');
    expect(detectProgramDialect('DEMO.H')).toBe('heidenhain');
    expect(detectProgramDialect('gcode/part.ngc')).toBe('gcode');
    expect(detectProgramDialect('gcode/part.nc')).toBe('gcode');
    expect(detectProgramDialect('gcode/part.gcode')).toBe('gcode');
    expect(detectProgramDialect('')).toBe('gcode');
  });

  it('loads .h without selecting it on backend, and uploads shadow .h.ngc on saveGcodeFile and cycleStart/step', async () => {
    const storage = new MockFileStorage();
    await storage.writeFile('gcode/pocket.h', '0 BEGIN PGM POCKET MM\n1 END PGM POCKET MM');
    await storage.writeFile(
      'data/Default.tbl',
      'SLOT ID LENGTH DIAMETER COMMENT IMAGE\n1 1001 2.0 0.5 "1/2 Ball Endmill" "ball.wrl"\n',
    );

    const transport = new MockTransport({ storage, tickIntervalMs: 0 });
    const setGcodeFileSpy = vi.spyOn(transport, 'setGcodeFile');
    const writeFileSpy = vi.spyOn(storage, 'writeFile');
    const invokeSpy = vi.spyOn(transport, 'invoke');

    const controller = new CncController({ transport, storage });
    await controller.connect();

    // Loading .h detects dialect and does NOT call transport.setGcodeFile('gcode/pocket.h')
    await controller.loadGcodeFile('gcode/pocket.h', true);
    expect(controller.store.getState().gcode.dialect).toBe('heidenhain');
    expect(setGcodeFileSpy).not.toHaveBeenCalled();

    // setCompiledProgram & setTranspileMode update store state
    controller.setCompiledProgram({
      compiledGcode: 'G21 G90\nG1 X10 Y20 F500\nM30',
      lineMap: { 2: 1 },
      warnings: ['Approx cycle'],
      transpileMode: 'flattened',
    });
    expect(controller.store.getState().gcode.compiledGcode).toContain('G1 X10 Y20 F500');
    expect(controller.store.getState().gcode.lineMap).toEqual({ 2: 1 });
    expect(controller.store.getState().gcode.transpileWarnings).toEqual(['Approx cycle']);
    expect(controller.store.getState().gcode.transpileMode).toBe('flattened');

    controller.setTranspileMode('structured');
    expect(controller.store.getState().gcode.transpileMode).toBe('structured');

    // saveGcodeFile writes real .h source AND uploads & selects shadow .h.ngc
    writeFileSpy.mockClear();
    setGcodeFileSpy.mockClear();
    await controller.saveGcodeFile('gcode/pocket.h', '0 BEGIN PGM POCKET MM\n1 L X10 Y20 F500\n2 END PGM POCKET MM');
    expect(writeFileSpy).toHaveBeenCalledWith(
      'gcode/pocket.h',
      '0 BEGIN PGM POCKET MM\n1 L X10 Y20 F500\n2 END PGM POCKET MM',
    );
    expect(writeFileSpy).toHaveBeenCalledWith(
      'gcode/pocket.h.ngc',
      'G21 G90\nG1 X10 Y20 F500\nM30',
    );
    expect(setGcodeFileSpy).toHaveBeenCalledWith('gcode/pocket.h.ngc');

    // cycleStart on clean .h ensures shadow .h.ngc is uploaded & selected before onCycleStart
    writeFileSpy.mockClear();
    setGcodeFileSpy.mockClear();
    invokeSpy.mockClear();
    await controller.cycleStart();
    expect(writeFileSpy).toHaveBeenCalledWith(
      'gcode/pocket.h.ngc',
      'G21 G90\nG1 X10 Y20 F500\nM30',
    );
    expect(setGcodeFileSpy).toHaveBeenCalledWith('gcode/pocket.h.ngc');
    expect(invokeSpy).toHaveBeenCalledWith('onCycleStart');

    // Halt back to idle/halted then test step() with shadow .h.ngc
    await controller.halt();
    writeFileSpy.mockClear();
    setGcodeFileSpy.mockClear();
    invokeSpy.mockClear();
    await controller.step();
    expect(writeFileSpy).toHaveBeenCalledWith(
      'gcode/pocket.h.ngc',
      'G21 G90\nG1 X10 Y20 F500\nM30',
    );
    expect(setGcodeFileSpy).toHaveBeenCalledWith('gcode/pocket.h.ngc');
    expect(invokeSpy).toHaveBeenCalledWith('onStep');

    // setGcodeText updates dialect when filename is provided
    controller.setGcodeText('G0 X0 Y0', 'gcode/plain.ngc');
    expect(controller.store.getState().gcode.dialect).toBe('gcode');

    // loadToolTable populates store.toolTable
    const tools = await controller.loadToolTable();
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      number: 1,
      id: 1001,
      type: 'ball',
      diameter: 12.7,
      length: 50.8,
      name: '1/2 Ball Endmill',
      shapeFile: 'ball.wrl',
    });
    expect(controller.store.getState().toolTable).toEqual(tools);

    controller.dispose();
  });

  it('keeps primary .h file open when backend reports shadow .h.ngc (relative or absolute) and prefers .h on auto-load', async () => {
    const storage = new MockFileStorage();
    const klartext = '0 BEGIN PGM PDF_PART MM\n1 L X+10 Y+20 R0 FMAX\n2 END PGM PDF_PART MM\n';
    const compiled = 'G21\nG90\nG0 X10 Y20\nM30\n';
    await storage.writeFile('gcode/pdf_part.h', klartext);
    await storage.writeFile('gcode/pdf_part.h.ngc', compiled);

    // 1. Fresh connect when backend already has shadow .h.ngc selected -> should auto-load primary .h
    const transport = new MockTransport({
      storage,
      tickIntervalMs: 0,
      initialGcodeFile: 'gcode/pdf_part.h.ngc',
    });
    const controller = new CncController({ transport, storage });
    await controller.connect();
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.store.getState().gcode.filename).toBe('gcode/pdf_part.h');
    expect(controller.store.getState().gcode.dialect).toBe('heidenhain');
    expect(controller.store.getState().gcode.text).toBe(klartext);

    // 2. Saving a generated .h file keeps .h primary even if backend reports an absolute shadow path
    controller.setGcodeText(klartext, 'gcode/pdf_part.h');
    controller.setCompiledProgram({ compiledGcode: compiled, lineMap: {}, warnings: [] });
    await controller.saveGcodeFile('gcode/pdf_part.h', klartext);

    expect(controller.store.getState().gcode.filename).toBe('gcode/pdf_part.h');
    expect(controller.store.getState().gcode.dialect).toBe('heidenhain');
    expect(controller.store.getState().gcode.text).toBe(klartext);

    controller.dispose();
  });
});

describe('coordinateSystem & computeMachineBoundsMm', () => {
  it('resolves presets and computes bounds for mill, laser top-left, rear-right, and soft limits', () => {
    const mill = resolveCoordinateSystem();
    expect(mill).toEqual(COORDINATE_SYSTEM_PRESETS['mill-xy']);

    // Standard mill: front-left, Z top -> X[0, 300], Y[0, 210], Z[-60, 0]
    const millBounds = computeMachineBoundsMm({
      dimX: 300 / 25.4,
      dimY: 210 / 25.4,
      dimZ: 60 / 25.4,
      axes: [{ name: 'X' }, { name: 'Y' }, { name: 'Z' }],
      coordinateSystem: COORDINATE_SYSTEM_PRESETS['mill-xy'],
    });
    expect(millBounds.minX).toBeCloseTo(0, 4);
    expect(millBounds.maxX).toBeCloseTo(300, 4);
    expect(millBounds.minY).toBeCloseTo(0, 4);
    expect(millBounds.maxY).toBeCloseTo(210, 4);
    expect(millBounds.minZ).toBeCloseTo(-60, 4);
    expect(millBounds.maxZ).toBeCloseTo(0, 4);

    // Laser top-left (rear-left origin, yDir=-1, zOrigin=bottom) -> X[0, 300], Y[0, 210], Z[0, 60]
    const laserBounds = computeMachineBoundsMm({
      dimX: 300 / 25.4,
      dimY: 210 / 25.4,
      dimZ: 60 / 25.4,
      axes: [{ name: 'X' }, { name: 'Y' }, { name: 'Z' }],
      coordinateSystem: COORDINATE_SYSTEM_PRESETS['laser-top-left'],
    });
    expect(laserBounds.minY).toBeCloseTo(0, 4);
    expect(laserBounds.maxY).toBeCloseTo(210, 4);
    expect(laserBounds.minZ).toBeCloseTo(0, 4);
    expect(laserBounds.maxZ).toBeCloseTo(60, 4);

    // Rear-right origin with standard +X/+Y -> X[-300, 0], Y[-210, 0]
    const rearRightBounds = computeMachineBoundsMm({
      dimX: 300 / 25.4,
      dimY: 210 / 25.4,
      dimZ: 60 / 25.4,
      axes: [{ name: 'X' }, { name: 'Y' }, { name: 'Z' }],
      coordinateSystem: {
        preset: 'custom',
        xDir: 1,
        yDir: 1,
        zDir: 1,
        primaryPlane: 'XY',
        originCorner: 'rear-right',
        zOrigin: 'top',
      },
    });
    expect(rearRightBounds.minX).toBeCloseTo(-300, 4);
    expect(rearRightBounds.maxX).toBeCloseTo(0, 4);
    expect(rearRightBounds.minY).toBeCloseTo(-210, 4);
    expect(rearRightBounds.maxY).toBeCloseTo(0, 4);

    // Explicit soft limits override envelope derivation
    const softLimitBounds = computeMachineBoundsMm({
      dimX: 10,
      dimY: 10,
      dimZ: 5,
      axes: [
        { name: 'X', softLimitNeg: -2, softLimitPos: 8 },
        { name: 'Y', softLimitNeg: 0, softLimitPos: 12 },
        { name: 'Z' },
      ],
    });
    expect(softLimitBounds.minX).toBeCloseTo(-50.8, 4);
    expect(softLimitBounds.maxX).toBeCloseTo(203.2, 4);
    expect(softLimitBounds.maxY).toBeCloseTo(304.8, 4);
  });

  it('keyboard adapter respects inverted Y direction in laser-top-left coordinate system', async () => {
    const transport = new MockTransport({ tickIntervalMs: 0 });
    const storage = new MockFileStorage();
    const controller = new CncController({ transport, storage });
    await controller.connect();

    controller.store.getState().setMachineConfig({
      ...parseMachineConfig({
        name: 'Laser',
        dimX: 12,
        dimY: 8,
        dimZ: 2,
        defaultUnit: 'mm',
        axes: [{ name: 'X' }, { name: 'Y' }, { name: 'Z' }],
        tplanner: {},
        coordinateSystem: COORDINATE_SYSTEM_PRESETS['laser-top-left'],
      }),
    });

    const listeners = new Map<string, Set<EventListener>>();
    const mockTarget = {
      addEventListener(type: string, fn: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
    };

    const jogSpy = vi.spyOn(transport, 'jog');
    const detach = createKeyboardAdapter(controller, {
      target: mockTarget as unknown as Window,
      slowSpeed: 1000,
    });

    const emit = (type: string, event: Record<string, unknown>) => {
      for (const fn of listeners.get(type) ?? []) {
        fn(event as unknown as Event);
      }
    };

    // With laser-top-left (yDir = -1), ArrowUp moves toward rear (Y-)
    emit('keydown', { key: 'ArrowUp', code: 'ArrowUp', shiftKey: false, repeat: false, target: null, preventDefault: () => {} });
    await Promise.resolve();
    expect(jogSpy).toHaveBeenCalledWith(1, -1000);

    emit('keyup', { key: 'ArrowUp', code: 'ArrowUp', target: null });
    await Promise.resolve();
    expect(jogSpy).toHaveBeenLastCalledWith(1, 0);

    detach();
    controller.dispose();
  });
});
