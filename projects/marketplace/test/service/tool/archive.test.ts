import { PassThrough, Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dataMocks = vi.hoisted(() => ({
  getToolList: vi.fn()
}));

vi.mock('../../../src/service/tool/data', () => dataMocks);

import {
  MarketplaceToolsNotFoundError,
  resolveBatchDownloadEntries,
  writeMarketplacePluginsZip
} from '../../../src/service/tool/archive';

const parseZipLocalHeaders = (zipBuffer: Buffer) => {
  const entries: Array<{ name: string; compressionMethod: number; data: Buffer }> = [];
  let offset = 0;

  while (offset + 30 <= zipBuffer.length) {
    const signature = zipBuffer.readUInt32LE(offset);
    if (signature !== 0x04034b50) break;

    const flags = zipBuffer.readUInt16LE(offset + 6);
    const compressionMethod = zipBuffer.readUInt16LE(offset + 8);
    const compressedSize = zipBuffer.readUInt32LE(offset + 18);
    const fileNameLength = zipBuffer.readUInt16LE(offset + 26);
    const extraLength = zipBuffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + fileNameLength + extraLength;
    const name = zipBuffer.subarray(nameStart, nameStart + fileNameLength).toString('utf8');

    // Data descriptor bit (bit 3): locate central directory / next signature or DD marker.
    let dataEnd = dataStart + compressedSize;
    if ((flags & 0x08) !== 0 && compressedSize === 0) {
      const ddOffset = zipBuffer.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), dataStart);
      if (ddOffset === -1) {
        throw new Error(`Missing data descriptor for ${name}`);
      }
      dataEnd = ddOffset;
      const recordedSize = zipBuffer.readUInt32LE(ddOffset + 8);
      entries.push({
        name,
        compressionMethod,
        data: zipBuffer.subarray(dataStart, dataStart + recordedSize)
      });
      offset = ddOffset + 16;
      continue;
    }

    entries.push({
      name,
      compressionMethod,
      data: zipBuffer.subarray(dataStart, dataEnd)
    });
    offset = dataEnd;
  }

  return entries;
};

describe('marketplace tool archive service', () => {
  beforeEach(() => {
    dataMocks.getToolList.mockReset();
  });

  it('sanitizes filenames, enforces .pkg suffix, deduplicates object keys, and resolves name collisions', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a',
        type: 'tool',
        downloadObjectKey: 'pkgs/official/tool-a.pkg',
        filename: '../unsafe dir/my tool.pkg'
      },
      {
        toolId: 'tool-a/child',
        type: 'tool',
        parentId: 'tool-a',
        downloadObjectKey: 'pkgs/official/tool-a.pkg',
        filename: '../unsafe dir/my tool.pkg'
      },
      {
        toolId: 'tool-b',
        type: 'tool',
        downloadObjectKey: 'pkgs/official/tool-b.pkg',
        filename: 'my tool.pkg'
      },
      {
        toolId: 'tool-c',
        type: 'tool',
        downloadObjectKey: 'pkgs/official/tool-c.pkg',
        filename: 'without-ext'
      }
    ]);

    const entries = await resolveBatchDownloadEntries({
      toolIds: ['tool-a', 'tool-a/child', 'tool-a', 'tool-b', 'tool-c'],
      type: 'tool'
    });

    expect(dataMocks.getToolList).toHaveBeenCalledWith({ type: 'tool' });
    expect(entries).toEqual([
      {
        toolId: 'tool-a',
        type: 'tool',
        objectKey: 'pkgs/official/tool-a.pkg',
        entryName: 'my_tool.pkg'
      },
      {
        toolId: 'tool-b',
        type: 'tool',
        objectKey: 'pkgs/official/tool-b.pkg',
        entryName: 'my_tool-2.pkg'
      },
      {
        toolId: 'tool-c',
        type: 'tool',
        objectKey: 'pkgs/official/tool-c.pkg',
        entryName: 'without-ext.pkg'
      }
    ]);
  });

  it('throws MarketplaceToolsNotFoundError when any requested tool is missing', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a',
        type: 'tool',
        downloadObjectKey: 'pkgs/tool-a.pkg'
      }
    ]);

    await expect(
      resolveBatchDownloadEntries({
        toolIds: ['tool-a', 'missing-tool']
      })
    ).rejects.toBeInstanceOf(MarketplaceToolsNotFoundError);
  });

  it('streams uncompressed (STORE) zip entries sequentially with exact byte preservation', async () => {
    const events: string[] = [];
    const payloadA = Buffer.from('PK\x03\x04-tool-a-content-'.repeat(20));
    const payloadB = Buffer.from('PK\x03\x04-tool-b-content-'.repeat(15));
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk) => chunks.push(Buffer.from(chunk)));

    const entries = [
      {
        toolId: 'tool-a',
        type: 'tool' as const,
        objectKey: 'pkgs/tool-a.pkg',
        entryName: 'tool-a.pkg'
      },
      {
        toolId: 'tool-b',
        type: 'tool' as const,
        objectKey: 'pkgs/tool-b.pkg',
        entryName: 'tool-b.pkg'
      }
    ];

    const firstStream = new Readable({
      read() {
        events.push('read-a');
        this.push(payloadA);
        this.push(null);
        events.push('end-a');
      }
    });

    await writeMarketplacePluginsZip({
      destination: output,
      entries,
      signal: new AbortController().signal,
      prefetchedFirstStream: firstStream,
      openEntryStream: async (objectKey) => {
        events.push(`open:${objectKey}`);
        return new Readable({
          read() {
            events.push('read-b');
            this.push(payloadB);
            this.push(null);
            events.push('end-b');
          }
        });
      }
    });

    // 确保第二个对象流严格在前一个对象流结束后才打开
    expect(events.indexOf('end-a')).toBeLessThan(events.indexOf('open:pkgs/tool-b.pkg'));

    const zipBuffer = Buffer.concat(chunks);
    const parsedEntries = parseZipLocalHeaders(zipBuffer);
    expect(parsedEntries).toHaveLength(2);
    expect(parsedEntries[0].name).toBe('tool-a.pkg');
    expect(parsedEntries[0].compressionMethod).toBe(0);
    expect(parsedEntries[0].data.equals(payloadA)).toBe(true);
    expect(parsedEntries[1].name).toBe('tool-b.pkg');
    expect(parsedEntries[1].compressionMethod).toBe(0);
    expect(parsedEntries[1].data.equals(payloadB)).toBe(true);
  });

  it('destroys active source stream when aborted', async () => {
    const controller = new AbortController();
    const output = new PassThrough();
    const activeStream = new Readable({ read() {} });
    const destroySpy = vi.spyOn(activeStream, 'destroy');

    const writePromise = writeMarketplacePluginsZip({
      destination: output,
      entries: [
        {
          toolId: 'tool-a',
          type: 'tool',
          objectKey: 'pkgs/tool-a.pkg',
          entryName: 'tool-a.pkg'
        }
      ],
      signal: controller.signal,
      prefetchedFirstStream: activeStream,
      openEntryStream: async () => activeStream
    });

    controller.abort(new Error('client cancelled'));

    await expect(writePromise).rejects.toThrow('client cancelled');
    expect(destroySpy).toHaveBeenCalled();
  });

  it('catches pre-consume errors on prefetched and subsequent entry streams without unhandled error events', async () => {
    const uncaughtErrors: unknown[] = [];
    const onUncaught = (error: unknown) => uncaughtErrors.push(error);
    process.on('uncaughtException', onUncaught);

    try {
      const earlyPrefetchedStream = new Readable({ read() {} });
      const earlyError = new Error('prefetched stream broke');
      const prefetchedPromise = writeMarketplacePluginsZip({
        destination: new PassThrough(),
        entries: [
          {
            toolId: 'tool-a',
            type: 'tool',
            objectKey: 'pkgs/tool-a.pkg',
            entryName: 'tool-a.pkg'
          }
        ],
        signal: new AbortController().signal,
        prefetchedFirstStream: earlyPrefetchedStream,
        openEntryStream: async () => new Readable({ read() {} })
      });
      earlyPrefetchedStream.destroy(earlyError);
      await expect(prefetchedPromise).rejects.toThrow('prefetched stream broke');

      const controller = new AbortController();
      const secondStream = new Readable({ read() {} });
      const destroySecondSpy = vi.spyOn(secondStream, 'destroy');
      const firstStream = Readable.from([Buffer.from('ok')]);

      const secondPromise = writeMarketplacePluginsZip({
        destination: new PassThrough(),
        entries: [
          {
            toolId: 'tool-a',
            type: 'tool',
            objectKey: 'pkgs/tool-a.pkg',
            entryName: 'tool-a.pkg'
          },
          {
            toolId: 'tool-b',
            type: 'tool',
            objectKey: 'pkgs/tool-b.pkg',
            entryName: 'tool-b.pkg'
          }
        ],
        signal: controller.signal,
        prefetchedFirstStream: firstStream,
        openEntryStream: async () => {
          controller.abort(new Error('aborted during second stream open'));
          secondStream.destroy(new Error('second stream destroyed by abort'));
          return secondStream;
        }
      });

      await expect(secondPromise).rejects.toThrow('aborted during second stream open');
      expect(destroySecondSpy).toHaveBeenCalled();
      await new Promise((resolve) => setImmediate(resolve));
      expect(uncaughtErrors).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
