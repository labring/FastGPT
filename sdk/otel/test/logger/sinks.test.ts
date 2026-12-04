import type { LogRecord } from '@logtape/logtape';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSinks } from '../../src/logger/sinks';

const output = vi.hoisted(() => ({
  console: Object.assign(vi.fn(), { [Symbol.dispose]: vi.fn() }),
  otel: Object.assign(vi.fn(), { [Symbol.asyncDispose]: vi.fn(async () => {}) })
}));

vi.mock('@logtape/logtape', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@logtape/logtape')>()),
  getConsoleSink: () => output.console
}));
vi.mock('../../src/logger/otel', () => ({ getOpenTelemetrySink: () => output.otel }));

describe('createSinks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { properties: { otel: false }, exported: false },
    { properties: { otel: true }, exported: true },
    { properties: { otel: undefined }, exported: true },
    { properties: { otel: null }, exported: true },
    { properties: { otel: 0 }, exported: true },
    { properties: {}, exported: true },
    { properties: { fastgpt: true }, exported: true }
  ])('only explicit otel=false blocks export: $properties', async ({ properties, exported }) => {
    const { sinks } = await createSinks({ otel: { serviceName: 'test', level: 'info' } });
    const record: LogRecord = {
      category: ['test'],
      level: 'info',
      message: ['Diagnostic'],
      rawMessage: 'Diagnostic',
      timestamp: 0,
      properties
    };

    sinks.console?.(record);
    sinks.otel?.(record);

    expect(output.console).toHaveBeenCalledExactlyOnceWith(record);
    expect(output.otel).toHaveBeenCalledTimes(exported ? 1 : 0);
    if (exported) expect(output.otel).toHaveBeenCalledWith(record);
  });

  it('preserves severity and sensitive-property filters even with otel=true', async () => {
    const { sinks } = await createSinks({
      console: false,
      otel: { serviceName: 'test', level: 'warning' },
      sensitiveProperties: ['secret']
    });
    const record: LogRecord = {
      category: ['test'],
      level: 'info',
      message: ['Diagnostic'],
      rawMessage: 'Diagnostic',
      timestamp: 0,
      properties: { otel: true }
    };

    sinks.otel?.(record);
    sinks.otel?.({ ...record, level: 'error', properties: { otel: true, secret: 'private' } });
    expect(output.otel).not.toHaveBeenCalled();

    const visible = { ...record, level: 'error' as const };
    sinks.otel?.(visible);
    expect(output.otel).toHaveBeenCalledExactlyOnceWith(visible);
  });

  it('forwards Symbol.dispose and Symbol.asyncDispose through filtered sinks', async () => {
    const isDisposable = (value: unknown): value is Disposable =>
      value !== null &&
      (typeof value === 'object' || typeof value === 'function') &&
      Symbol.dispose in value &&
      typeof Reflect.get(value, Symbol.dispose) === 'function';
    const isAsyncDisposable = (value: unknown): value is AsyncDisposable =>
      value !== null &&
      (typeof value === 'object' || typeof value === 'function') &&
      Symbol.asyncDispose in value &&
      typeof Reflect.get(value, Symbol.asyncDispose) === 'function';

    const { sinks } = await createSinks({
      console: { enabled: true, level: 'info' },
      otel: { serviceName: 'test', level: 'info' }
    });

    expect(isDisposable(sinks.console)).toBe(true);
    expect(isAsyncDisposable(sinks.otel)).toBe(true);
    if (!isDisposable(sinks.console) || !isAsyncDisposable(sinks.otel)) {
      throw new Error('Expected disposable sinks');
    }

    sinks.console[Symbol.dispose]();
    await sinks.otel[Symbol.asyncDispose]();

    expect(output.console[Symbol.dispose]).toHaveBeenCalledTimes(1);
    expect(output.otel[Symbol.asyncDispose]).toHaveBeenCalledTimes(1);
  });
});
