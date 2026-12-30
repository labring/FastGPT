import { describe, expect, it } from 'vitest';
import { createSender } from '../../src/pool/ipc';
import { executeSchema, messageSchema } from '../../src/pool/runtime';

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

  it('strips extra fields from envelopes and requests before dispatch', () => {
    const task = { code: 'main', variables: {} };
    expect(
      executeSchema.parse({ ...task, internalIpAllowlist: ['https://api.example.org'] })
    ).toEqual(task);
    for (const request of [
      { method: 'health' },
      { method: 'js', task },
      { method: 'python', task }
    ]) {
      const message = { id: 1, label: 'extra', request: { ...request, label: 'extra' } };
      expect(messageSchema.parse(message)).toEqual({ id: 1, request });
    }
  });

  it('rejects invalid request IDs, methods and tasks', () => {
    const request = { method: 'js', task: { code: 'main' } };
    expect(messageSchema.safeParse({ id: 0, request }).success).toBe(false);
    expect(
      messageSchema.safeParse({ id: 1, request: { ...request, method: 'unknown' } }).success
    ).toBe(false);
    expect(
      messageSchema.safeParse({ id: 1, request: { ...request, task: { code: '' } } }).success
    ).toBe(false);
  });
});
