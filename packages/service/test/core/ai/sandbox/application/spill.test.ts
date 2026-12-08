import { describe, expect, it, vi } from 'vitest';
import type { SandboxSpillWriter } from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/sandbox/spill';
import { spillToolResponseToSandbox } from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/sandbox/spill';

const createSandbox = ({
  writeFiles,
  createDirectories = vi.fn().mockResolvedValue(undefined)
}: {
  writeFiles: SandboxSpillWriter['writeFiles'];
  createDirectories?: SandboxSpillWriter['createDirectories'];
}): SandboxSpillWriter => ({ writeFiles, createDirectories });

describe('spillToolResponseToSandbox', () => {
  it('writes the raw response under the tool-results directory and returns its path', async () => {
    const writeFiles = vi.fn().mockResolvedValue([{ path: '.fastgpt/tool-results/call_1.json' }]);
    const sandbox = createSandbox({ writeFiles });

    const result = await spillToolResponseToSandbox({
      sandbox,
      callId: 'call_1',
      content: '{"rows":[]}'
    });

    expect(result).toEqual({ path: '.fastgpt/tool-results/call_1.json' });
    expect(writeFiles).toHaveBeenCalledWith([
      { path: '.fastgpt/tool-results/call_1.json', data: '{"rows":[]}' }
    ]);
  });

  it('keeps the call id inside one path segment', async () => {
    const writeFiles = vi.fn().mockResolvedValue([{}]);
    const sandbox = createSandbox({ writeFiles });

    await spillToolResponseToSandbox({
      sandbox,
      callId: '../escape/../../etc',
      content: 'x'
    });

    const [[entry]] = writeFiles.mock.calls[0];
    expect(entry.path.startsWith('.fastgpt/tool-results/')).toBe(true);
    expect(entry.path.includes('..')).toBe(false);
  });

  it('reports a write error instead of throwing so compression can continue', async () => {
    const writeFiles = vi
      .fn()
      .mockResolvedValue([
        { path: '.fastgpt/tool-results/call_1.json', error: new Error('disk full') }
      ]);
    const sandbox = createSandbox({ writeFiles });

    const result = await spillToolResponseToSandbox({
      sandbox,
      callId: 'call_1',
      content: 'x'
    });

    expect(result).toEqual({ error: 'disk full' });
  });

  it('reports a thrown directory error instead of throwing', async () => {
    const sandbox = createSandbox({
      writeFiles: vi.fn(),
      createDirectories: vi.fn().mockRejectedValue(new Error('sandbox gone'))
    });

    const result = await spillToolResponseToSandbox({
      sandbox,
      callId: 'call_1',
      content: 'x'
    });

    expect(result).toEqual({ error: 'sandbox gone' });
  });
});