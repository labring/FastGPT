import { vi } from 'vitest';

type SignalListener = (signal: NodeJS.Signals) => void;

/** 最小进程替身：记录信号监听器并以 `vi.fn` 捕获 `exit`（附 `exited` Promise），供退出编排单测复用。 */
export const createProcessMock = () => {
  const listeners = new Map<NodeJS.Signals, Set<SignalListener>>();
  const exitDeferred = Promise.withResolvers<number | undefined>();
  const processRef = {
    on: vi.fn((signal: NodeJS.Signals, listener: SignalListener) => {
      const set = listeners.get(signal) ?? new Set<SignalListener>();
      set.add(listener);
      listeners.set(signal, set);
    }),
    removeListener: vi.fn((signal: NodeJS.Signals, listener: SignalListener) => {
      listeners.get(signal)?.delete(listener);
    }),
    listeners: vi.fn((signal: NodeJS.Signals) => [...(listeners.get(signal) ?? [])]),
    exit: vi.fn((code?: number) => {
      exitDeferred.resolve(code);
    })
  };
  return {
    processRef,
    exited: exitDeferred.promise,
    emit: (signal: NodeJS.Signals) => {
      for (const listener of [...(listeners.get(signal) ?? [])]) listener(signal);
    },
    listenerCount: (signal: NodeJS.Signals) => listeners.get(signal)?.size ?? 0
  };
};
