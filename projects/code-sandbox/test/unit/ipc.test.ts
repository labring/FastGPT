import { describe, expect, it } from 'vitest';
import { createSender } from '../../src/pool/ipc';
import { requestSchema } from '../../src/pool/runtime';

describe('sandbox scheduler IPC', () => {
  it('waits for each write callback even when the transport reports backpressure', async () => {
    const writes: object[] = [];
    const callbacks: ((err: Error | null) => void)[] = [];
    const send = createSender((data, done) => {
      writes.push(data);
      callbacks.push(done);
      return false;
    });
    const first = send({ id: 1 });
    const second = send({ id: 2 });
    await Promise.resolve();
    expect(writes).toEqual([{ id: 1 }]);
    callbacks[0](null);
    await first;
    expect(writes).toEqual([{ id: 1 }, { id: 2 }]);
    callbacks[1](new Error('IPC closed'));
    await expect(second).rejects.toThrow('IPC closed');
  });

  it('accepts only health and validated JS/Python tasks', () => {
    const task = { code: 'main', variables: {} };
    expect(requestSchema.parse({ method: 'health' })).toEqual({ method: 'health' });
    for (const method of ['js', 'python']) {
      expect(requestSchema.parse({ method, task })).toEqual({ method, task });
      expect(requestSchema.safeParse({ method, task: { ...task, code: '' } }).success).toBe(false);
    }
    expect(requestSchema.safeParse({ method: 'unknown', task }).success).toBe(false);
  });
});
