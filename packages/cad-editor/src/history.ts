export interface HistoryState<T> {
  past: T[];
  present: T;
  future: T[];
  maxEntries: number;
}

export function createHistory<T>(initial: T, maxEntries = 100): HistoryState<T> {
  return {
    past: [],
    present: initial,
    future: [],
    maxEntries,
  };
}

export function pushHistory<T>(state: HistoryState<T>, next: T): HistoryState<T> {
  if (Object.is(state.present, next)) return state;
  const nextPast = [...state.past, state.present];
  if (nextPast.length > state.maxEntries) {
    nextPast.splice(0, nextPast.length - state.maxEntries);
  }
  return {
    ...state,
    past: nextPast,
    present: next,
    future: [],
  };
}

export function undoHistory<T>(state: HistoryState<T>): HistoryState<T> {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1]!;
  return {
    ...state,
    past: state.past.slice(0, -1),
    present: previous,
    future: [state.present, ...state.future],
  };
}

export function redoHistory<T>(state: HistoryState<T>): HistoryState<T> {
  if (state.future.length === 0) return state;
  const next = state.future[0]!;
  return {
    ...state,
    past: [...state.past, state.present],
    present: next,
    future: state.future.slice(1),
  };
}

export function canUndo<T>(state: HistoryState<T>): boolean {
  return state.past.length > 0;
}

export function canRedo<T>(state: HistoryState<T>): boolean {
  return state.future.length > 0;
}
