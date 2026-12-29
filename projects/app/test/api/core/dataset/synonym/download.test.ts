vi.mock('@fastgpt/dal/db/container', async (load) => ({
  ...(await load<typeof import('@fastgpt/dal/db/container')>()),
  injectRepo: mockInjectRepo
}));
import { StreamCall } from '@test/utils/request';
import { readXlsxRows } from '@test/utils/xlsx';
import { XLSX_CONTENT_TYPE } from '@fastgpt/global/common/file/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetConfigById, mockAuthDataset, mockGetDatasetSynonymMappings, mockInjectRepo } =
  vi.hoisted(() => ({
    mockInjectRepo: vi.fn(),
    mockGetConfigById: vi.fn(),
    mockAuthDataset: vi.fn(),
    mockGetDatasetSynonymMappings: vi.fn()
  }));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/core/dataset/synonym/service', () => ({
  assertDatasetSynonymEnabled: vi.fn(),
  datasetSynonymService: {
    getConfigById: mockGetConfigById
  }
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: mockAuthDataset
}));

import { withDownloadTicket } from '@test/utils/exportDownload';
import signExport from '@/pages/api/core/dataset/synonym/download/getDownloadTicket';
import downloadExport from '@/pages/api/core/dataset/synonym/download';
const downloadHandler = withDownloadTicket(signExport, downloadExport);

const synonymId = '68ee0bd23d17260b7829b136';
const teamId = '68ee0bd23d17260b7829b132';
const datasetId = '68ee0bd23d17260b7829b134';

describe('dataset synonym download API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInjectRepo.mockReturnValue({ findExportPage: mockGetDatasetSynonymMappings });
    mockAuthDataset.mockResolvedValue({ teamId, tmbId: teamId });
    mockGetDatasetSynonymMappings.mockResolvedValue({
      items: [{ standardizedTerm: '退款', synonymTerms: ['退,款'] }]
    });
  });

  it('stops before the final version lookup when the last mapping page disconnects', async () => {
    mockGetConfigById.mockResolvedValue({ teamId, datasetId, version: 3, enabled: true });
    const result = StreamCall(
      (req, res) => {
        mockGetDatasetSynonymMappings.mockImplementationOnce(async () => {
          res.destroy();
          return { items: [{ standardizedTerm: 'A', synonymTerms: ['a'] }] };
        });
        return downloadHandler(req, res);
      },
      { body: { id: synonymId } }
    );
    await expect(result).rejects.toThrow();
    expect(mockGetDatasetSynonymMappings).toHaveBeenCalledOnce();
    expect(mockGetConfigById).toHaveBeenCalledTimes(2);
  });

  it('computes the header from later pages and keeps the same cursor order and version on both passes', async () => {
    mockGetConfigById.mockResolvedValue({ teamId, datasetId, version: 3, enabled: true });
    mockGetDatasetSynonymMappings.mockImplementation(async ({ cursor }) =>
      cursor === undefined
        ? { items: [{ standardizedTerm: 'A', synonymTerms: ['a'] }], nextCursor: 'a' }
        : { items: [{ standardizedTerm: 'B', synonymTerms: ['b', 'c'] }] }
    );
    const response = await StreamCall(downloadHandler, { body: { id: synonymId } });
    expect(
      mockGetDatasetSynonymMappings.mock.calls.map(([query]) => [query.fileVersion, query.cursor])
    ).toEqual([
      [3, undefined],
      [3, 'a'],
      [3, undefined],
      [3, 'a']
    ]);
    expect(readXlsxRows(response.buffer)).toEqual([
      ['标准术语', '同义词', '同义词'],
      ['A', 'a', ''],
      ['B', 'b', 'c']
    ]);
  });

  it('uses version-scoped search pages on both passes without the optional export cursor', async () => {
    mockGetConfigById.mockResolvedValue({ teamId, datasetId, version: 3, enabled: true });
    const searchPage = vi.fn(async ({ offset }: { offset: number }) => ({
      total: 101,
      list: offset
        ? [{ standardizedTerm: 'B', synonymTerms: ['b', 'c'] }]
        : Array.from({ length: 100 }, (_, i) => ({
            standardizedTerm: 'A' + i,
            synonymTerms: ['a']
          }))
    }));
    mockInjectRepo.mockReturnValue({ searchPage });
    const result = await StreamCall(downloadHandler, { body: { id: synonymId } });
    expect(searchPage.mock.calls.map(([query]) => query)).toEqual(
      [0, 100, 0, 100].map((offset) => ({ teamId, datasetId, fileVersion: 3, offset, limit: 100 }))
    );
    const rows = readXlsxRows(result.buffer);
    expect(rows).toHaveLength(102);
    expect(rows[0]).toEqual(['标准术语', '同义词', '同义词']);
    expect(rows.at(-1)).toEqual(['B', 'b', 'c']);
  });

  it.each(['legacy.csv', 'legacy.xls', 'legacy.xlsx'])(
    'generates an XLSX workbook from active mappings for %s',
    async (fileName) => {
      mockGetConfigById.mockResolvedValue({
        _id: synonymId,
        teamId,
        datasetId,
        version: 1,
        enabled: true,
        fileName
      });
      const res = await StreamCall(downloadHandler, { query: { id: synonymId } });

      expect(mockGetConfigById).toHaveBeenCalledWith({ id: synonymId, useReadReplica: false });
      expect(mockAuthDataset).toHaveBeenCalledWith(expect.objectContaining({ datasetId }));
      expect(mockGetDatasetSynonymMappings).toHaveBeenCalledWith({
        teamId,
        datasetId,
        fileVersion: 1
      });
      expect(res.headers['Content-Disposition']).toContain('legacy.xlsx');
      expect(res.headers['Content-Type']).toBe(XLSX_CONTENT_TYPE);
      expect(readXlsxRows(res.buffer)).toEqual([
        ['标准术语', '同义词'],
        ['退款', '退,款']
      ]);
    }
  );
});

it('rejects a replaced synonym version before reading either mapping set', async () => {
  mockAuthDataset.mockResolvedValue({ teamId, tmbId: teamId });
  const config = { teamId, datasetId, version: 1, enabled: true };
  mockGetConfigById.mockResolvedValueOnce(config).mockResolvedValueOnce({ ...config, version: 2 });
  mockGetDatasetSynonymMappings.mockClear();
  await expect(StreamCall(downloadHandler, { query: { id: synonymId } })).rejects.toBe(
    'archiveInvalidTicket'
  );
  expect(mockGetDatasetSynonymMappings).not.toHaveBeenCalled();
});
