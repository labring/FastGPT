import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'readline';
import { Readable } from 'stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessPool } from '../../src/pool/process-pool';
import { escapeJsonLineSeparators, serializeJsonLine } from '../../src/utils';
import { runSandboxHttpRequest } from '../../src/utils/sandbox-http';

vi.mock('../../src/utils/sandbox-http', async () => {
  const actual = await vi.importActual<typeof import('../../src/utils/sandbox-http')>(
    '../../src/utils/sandbox-http'
  );
  return {
    ...actual,
    runSandboxHttpRequest: vi.fn()
  };
});

const readAllLines = (input: string) =>
  new Promise<string[]>((resolve) => {
    const lines: string[] = [];
    const rl = createInterface({ input: Readable.from([input]), terminal: false });
    rl.on('line', (line) => lines.push(line));
    rl.on('close', () => resolve(lines));
  });

describe('serializeJsonLine', () => {
  it('escapes U+2028 and U+2029 so Node.js readline never splits JSONL messages', async () => {
    const payload = {
      code: 'function main({ quoteQA }) { return { count: quoteQA.length }; }',
      variables: {
        quoteQA: [
          {
            q: '标题\u2028第二行',
            a: '正文\u2029段落\r\n换行\n结尾',
            updateTime: new Date('2026-12-28T00:00:00.000Z')
          }
        ]
      },
      timeoutMs: 10000
    };

    // 对照：原生 JSON.stringify 会保留 U+2028/U+2029，被 readline 截断导致 Invalid JSON input。
    const rawLines = await readAllLines(JSON.stringify(payload) + '\n');
    expect(rawLines.length).toBeGreaterThan(1);
    expect(() => JSON.parse(rawLines[0])).toThrow();

    const wire = serializeJsonLine(payload);
    expect(wire.endsWith('\n')).toBe(true);
    expect(wire).not.toContain('\u2028');
    expect(wire).not.toContain('\u2029');

    const lines = await readAllLines(wire);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      code: payload.code,
      variables: {
        quoteQA: [
          {
            q: '标题\u2028第二行',
            a: '正文\u2029段落\r\n换行\n结尾',
            updateTime: '2026-12-28T00:00:00.000Z'
          }
        ]
      },
      timeoutMs: 10000
    });
  });

  it('keeps strings without line separators unchanged', () => {
    const raw = JSON.stringify({ ok: true, msg: 'hello world' });
    expect(escapeJsonLineSeparators(raw)).toBe(raw);
  });
});

const unicodeText = 'first\u2028second\u2029third';
const httpResponseText = 'response\u2028first\u2029second';

const withWorker = async (
  { executable, args }: { executable: string; args: string[] },
  run: (send: (message: unknown) => void, receive: () => Promise<unknown>) => Promise<void>
) => {
  const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout, terminal: false });
  const output = lines[Symbol.asyncIterator]();
  const send = (message: unknown) => child.stdin.write(serializeJsonLine(message));
  const receive = async () => {
    const line = await output.next();
    if (line.done) {
      throw new Error('Worker stdout closed before sending a JSONL message');
    }
    return JSON.parse(line.value);
  };

  try {
    await run(send, receive);
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
};

const jsWorkerArgs = [
  '--import',
  'tsx',
  fileURLToPath(new URL('../../src/pool/worker.ts', import.meta.url))
];
const pythonWorkerArgs = [
  fileURLToPath(new URL('../../src/isolated/python-bootstrap.py', import.meta.url))
];

describe('worker JSONL framing', () => {
  it('keeps consecutive JS task results intact after a serialization failure', async () => {
    await withWorker(
      { executable: process.execPath, args: jsWorkerArgs },
      async (send, receive) => {
        send({ type: 'init', requestLimits: { maxOutputSize: 128 } });
        expect(await receive()).toEqual({ type: 'ready' });

        const task = {
          code: 'function main({ text }) { return { toJSON() { throw new Error(text); } }; }',
          variables: { text: unicodeText }
        };
        send(task);
        expect(await receive()).toMatchObject({
          success: false,
          message: `Failed to serialize output: ${unicodeText}`,
          workerRecycle: 'output_serialize'
        });

        // The fallback is 123 UTF-8 bytes before escaping and 153 bytes on the wire.
        send({ ...task, variables: { text: '\u2029'.repeat(10) } });
        expect(await receive()).toMatchObject({ success: false, workerRecycle: 'output_limit' });

        send({
          code: 'function main({ text }) { return text; }',
          variables: { text: unicodeText }
        });
        expect(await receive()).toMatchObject({ success: true, data: { codeReturn: unicodeText } });
      }
    );
  });

  it('round-trips separators through Python HTTP RPC', async () => {
    await withWorker({ executable: 'python3', args: pythonWorkerArgs }, async (send, receive) => {
      send({ type: 'init' });
      expect(await receive()).toEqual({ type: 'ready' });

      send({
        code: "def main(text):\n    return http_request('https://example.test', method='POST', body=text)",
        variables: { text: unicodeText }
      });
      expect(await receive()).toMatchObject({
        type: 'http_request',
        id: 'http-1',
        payload: { url: 'https://example.test', method: 'POST', body: unicodeText }
      });

      send({
        type: 'http_response',
        id: 'http-1',
        success: true,
        payload: { data: unicodeText }
      });
      expect(await receive()).toMatchObject({
        success: true,
        data: { codeReturn: { data: unicodeText } }
      });
    });
  });
});

describe('ProcessPool JSONL framing', () => {
  let pool: ProcessPool | undefined;

  afterEach(async () => {
    await pool?.shutdown();
    pool = undefined;
  });

  it('round-trips separators through task dispatch and HTTP response writes', async () => {
    const sentBodies: unknown[] = [];
    vi.mocked(runSandboxHttpRequest).mockImplementation(async ({ payload }) => {
      sentBodies.push(payload.body);
      return { data: httpResponseText };
    });

    pool = new ProcessPool(1);
    await pool.init();
    const result = await pool.execute({
      code: `async function main({ text }) {
        const received = await httpRequest('https://example.test', { method: 'POST', body: text });
        return { sent: text, received };
      }`,
      variables: { text: unicodeText }
    });

    expect(sentBodies).toEqual([unicodeText]);
    expect(result).toMatchObject({
      success: true,
      data: {
        codeReturn: {
          sent: unicodeText,
          received: { data: httpResponseText }
        }
      }
    });
  });
});
