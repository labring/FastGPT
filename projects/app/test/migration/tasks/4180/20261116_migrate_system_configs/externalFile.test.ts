import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemInstanceConfigRawDocDTO } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo.type';

const mocks = vi.hoisted(() => ({
  doc: undefined as
    | {
        _id: string;
        domain?: string;
        revision?: number;
        overrides: Record<string, unknown>;
        explicitDefaultPaths?: unknown;
      }
    | undefined,
  updateCalls: [] as Array<{ expectedRevision?: number; id: string }>,
  updateResult: undefined as { matchedCount: number; modifiedCount: number } | undefined,
  onUpdateAttempt: undefined as
    | (() =>
        | Promise<{ matchedCount: number; modifiedCount: number } | undefined>
        | { matchedCount: number; modifiedCount: number }
        | undefined)
    | undefined,
  assertActive: vi.fn<() => Promise<void>>()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemInstanceConfigContainerMock } =
    await import('@test/utils/systemInstanceConfigFixture');
  return createSystemInstanceConfigContainerMock(actual, {
    isolated: true,
    mockHandlers: {
      findRawByDomain: async () =>
        mocks.doc ? (structuredClone(mocks.doc) as SystemInstanceConfigRawDocDTO) : null,
      updateRawByCas: async ({ data }) => {
        mocks.updateCalls.push({ id: data.id, expectedRevision: data.expectedRevision });
        if (mocks.onUpdateAttempt) {
          const overrideResult = await mocks.onUpdateAttempt();
          if (overrideResult !== undefined) {
            return overrideResult;
          }
        }
        if (mocks.updateResult !== undefined) {
          return mocks.updateResult;
        }
        if (!mocks.doc || mocks.doc.revision !== data.expectedRevision) {
          return { matchedCount: 0, modifiedCount: 0 };
        }
        if (data.setPatchEntries) {
          Object.assign(mocks.doc.overrides, data.setPatchEntries);
        }
        mocks.doc.revision = (mocks.doc.revision ?? 0) + 1;
        return { matchedCount: 1, modifiedCount: 1 };
      }
    }
  });
});

import {
  backfillExternalFileCheck,
  verifyExternalFileCheck
} from '@/migration/tasks/4180/20261116_migrate_system_configs/backfill';

const run = () => backfillExternalFileCheck({ assertActive: mocks.assertActive });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.updateCalls = [];
  mocks.updateResult = undefined;
  mocks.onUpdateAttempt = undefined;
  mocks.doc = {
    _id: 'security-doc',
    domain: 'security',
    revision: 3,
    overrides: {},
    explicitDefaultPaths: []
  };
  mocks.assertActive.mockResolvedValue(undefined);
});

describe('backfillExternalFileCheck', () => {
  it.each([{ list: [] }, { list: ['files.example.com'] }])(
    'preserves the old allowlist and its effective restriction: %j',
    async ({ list }) => {
      mocks.doc!.overrides = { fileUrlWhitelist: list, csrfEnabled: false };
      expect(await run()).toEqual({ updatedDocuments: 1 });
      expect(mocks.doc!.overrides).toEqual({
        fileUrlWhitelist: list,
        csrfEnabled: false,
        checkExternalFile: list.length > 0
      });
      expect(mocks.doc!.revision).toBe(4);
      await verifyExternalFileCheck();
      expect(await run()).toEqual({ updatedDocuments: 0 });
      expect(mocks.updateCalls).toHaveLength(1);
    }
  );

  it('updates a supported legacy string-id domain through the native collection', async () => {
    mocks.doc = {
      _id: 'security',
      revision: 3,
      overrides: { fileUrlWhitelist: ['cdn.example.com'] }
    };
    await run();
    expect(mocks.updateCalls[0]).toEqual({ id: 'security', expectedRevision: 3 });
    expect(mocks.doc.overrides.checkExternalFile).toBe(true);
  });

  it('defaults to off without a historical list', async () => {
    await run();
    expect(mocks.doc!.overrides).toEqual({ checkExternalFile: false });
  });

  it.each([false, true])('preserves an explicit switch value %s', async (enabled) => {
    mocks.doc!.overrides = { fileUrlWhitelist: ['files.example.com'], checkExternalFile: enabled };
    expect(await run()).toEqual({ updatedDocuments: 0 });
    expect(mocks.updateCalls).toHaveLength(0);
  });

  it('preserves a false value pruned into explicitDefaultPaths', async () => {
    mocks.doc!.overrides = { fileUrlWhitelist: ['files.example.com'] };
    mocks.doc!.explicitDefaultPaths = ['checkExternalFile'];
    expect(await run()).toEqual({ updatedDocuments: 0 });
    await expect(verifyExternalFileCheck()).resolves.toBeUndefined();
    expect(mocks.updateCalls).toHaveLength(0);
  });

  it('rejects malformed explicit-default metadata instead of treating a string as a saved false', async () => {
    mocks.doc!.overrides = { fileUrlWhitelist: ['files.example.com'] };
    mocks.doc!.explicitDefaultPaths = 'checkExternalFile';
    await expect(run()).rejects.toThrow('Invalid security instance config explicitDefaultPaths');
    await expect(verifyExternalFileCheck()).rejects.toThrow(
      'Invalid security instance config explicitDefaultPaths'
    );
    expect(mocks.updateCalls).toHaveLength(0);
  });

  it('recomputes from the current list after a concurrent update', async () => {
    mocks.doc!.overrides = { fileUrlWhitelist: ['files.example.com'] };
    let triggered = false;
    mocks.onUpdateAttempt = () => {
      if (triggered) return undefined;
      triggered = true;
      mocks.doc!.revision = (mocks.doc!.revision ?? 0) + 1;
      mocks.doc!.overrides.fileUrlWhitelist = [];
      return { matchedCount: 0, modifiedCount: 0 };
    };
    await run();
    expect(mocks.doc!.overrides.checkExternalFile).toBe(false);
    expect(mocks.updateCalls.map((call) => call.expectedRevision)).toEqual([3, 4]);
  });

  it('stops before writing after lease loss and fails on repeated conflicts', async () => {
    mocks.assertActive.mockRejectedValueOnce(new Error('lease lost'));
    await expect(run()).rejects.toThrow('lease lost');
    expect(mocks.updateCalls).toHaveLength(0);
    mocks.updateResult = { matchedCount: 0, modifiedCount: 0 };
    await expect(run()).rejects.toThrow('repeatedly conflicted');
    expect(mocks.updateCalls).toHaveLength(5);
  });

  it('rejects missing documents but retains invalid fields during backfill', async () => {
    mocks.doc = undefined;
    await expect(run()).rejects.toThrow('Security instance config is missing');
    mocks.doc = {
      domain: 'security',
      _id: 'security',
      revision: 3,
      overrides: { fileUrlWhitelist: [123] }
    };
    await expect(run()).resolves.toEqual({ updatedDocuments: 1 });
    expect(mocks.doc.overrides.fileUrlWhitelist).toEqual([123]);
    expect(mocks.doc.overrides.checkExternalFile).toBe(true);
    await expect(verifyExternalFileCheck()).resolves.toBeUndefined();

    mocks.doc = {
      domain: 'security',
      _id: 'security',
      revision: 3,
      overrides: { fileUrlWhitelist: null }
    };
    await expect(run()).resolves.toEqual({ updatedDocuments: 1 });
    expect(mocks.doc.overrides.checkExternalFile).toBe(false);

    mocks.doc = {
      _id: 'security',
      domain: 'security',
      revision: 3,
      overrides: { fileUrlWhitelist: { legacy: 'allowed.example.com' } }
    };
    await expect(run()).resolves.toEqual({ updatedDocuments: 1 });
    expect(mocks.doc.overrides.checkExternalFile).toBe(true);
  });
});

describe('verifyExternalFileCheck', () => {
  it('rejects a missing document or switch instead of reporting success', async () => {
    await expect(verifyExternalFileCheck()).rejects.toThrow('incomplete');
    mocks.doc = undefined;
    await expect(verifyExternalFileCheck()).rejects.toThrow('missing');
  });
});
