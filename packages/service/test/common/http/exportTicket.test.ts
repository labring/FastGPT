import { it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { createExportTicket, assertExportScope } from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const headers = { cookie: 'fastgpt_access_token=test-session' };
const schema = z.array(z.string());
const issuer = createExportTicket({ path: exportPaths.audit, schema });
const sign = async (data: string[] = ['row']) =>
  issuer.sign(async () => ({ scope: ['team', 'member'], data }))(
    createNextHttpContext({ headers }).req
  );
function request(ticket: string, auth: Record<string, string> = headers) {
  const { req, res } = createNextHttpContext({ method: 'GET', query: { ticket }, headers: auth });
  return [req, res] as const;
}

it('binds purpose and credentials, accepts 50,000 IDs and admits one concurrent writer', async () => {
  const set = vi.spyOn(redisCacheAdapter, 'set');
  const ids = Array.from({ length: 50000 }, (_, i) => i.toString().padStart(24, '0'));
  const { ticket } = await sign(ids);
  const saved = set.mock.calls.at(-1)![0];
  expect(saved.ttlMs).toBe(60000);
  expect(JSON.stringify(saved)).not.toContain(ticket);
  expect(JSON.stringify(saved)).not.toContain('test-session');
  const writer = vi.fn(async () => {});
  const download = createExportTicket({ path: exportPaths.audit, schema }).download(
    async (_req, _res, { scope, data }) => {
      assertExportScope(scope, ['team', 'member']);
      expect(data).toEqual(ids);
      await writer();
    }
  );
  await expect(download(...request(ticket, {}))).rejects.toBe(DatasetErrEnum.archiveInvalidTicket);
  await expect(
    createExportTicket({ path: exportPaths.adminAudit, schema }).download(writer)(
      ...request(ticket)
    )
  ).rejects.toBe(DatasetErrEnum.archiveInvalidTicket);
  const results = await Promise.allSettled([
    download(...request(ticket)),
    download(...request(ticket))
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(writer).toHaveBeenCalledOnce();
});
it('limits serialized UTF-8, fails closed on storage failure and expires unused tickets', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await expect(sign(['字'.repeat(3_000_000)])).rejects.toBe(DatasetErrEnum.archiveLimitExceeded);
  const { ticket } = await sign();
  vi.setSystemTime(Date.now() + 60001);
  await expect(issuer.download(async () => {})(...request(ticket))).rejects.toBe(
    DatasetErrEnum.archiveInvalidTicket
  );
  vi.spyOn(redisCacheAdapter, 'set').mockRejectedValueOnce(new Error('offline'));
  await expect(sign()).rejects.toThrow('offline');
});
it('retains an unreserved ticket, clears attachment headers on failure and never replays after consumption', async () => {
  const { ticket } = await sign();
  await expect(
    issuer.download(async () => {
      throw new Error('busy');
    }, true)(...request(ticket))
  ).rejects.toThrow('busy');
  const [req, res] = request(ticket);
  await expect(
    issuer.download(async (_req, res, { consume }) => {
      await consume();
      res.setHeader('Content-Disposition', 'attachment');
      res.setHeader('Content-Length', 100);
      throw new Error('failed');
    }, true)(req, res)
  ).rejects.toThrow('failed');
  expect(res.getHeader('Content-Disposition')).toBeUndefined();
  expect(res.getHeader('Content-Length')).toBeUndefined();
  await expect(issuer.download(async () => {})(...request(ticket))).rejects.toBe(
    DatasetErrEnum.archiveInvalidTicket
  );
});

it('rejects corrupt payloads without echoing them, and does not expire an active stream', async () => {
  const writer = vi.fn(async () => {
    vi.setSystemTime(Date.now() + 61000);
  });
  const consume = issuer.download(writer);
  vi.spyOn(redisCacheAdapter, 'getAndDelete').mockResolvedValueOnce('broken payload');
  await expect(consume(...request('unused'))).rejects.toBe(DatasetErrEnum.archiveInvalidTicket);
  expect(writer).not.toHaveBeenCalled();
  vi.useFakeTimers({ toFake: ['Date'] });
  const { ticket } = await sign();
  await consume(...request(ticket));
  expect(writer).toHaveBeenCalledOnce();
});

it('does not let another API key take a ticket or override a fixed selection', async () => {
  const credentials = { authorization: 'Bearer source-key' };
  const api = createExportTicket({ path: exportPaths.exportLogs, schema });
  const { ticket } = await api.sign(async () => ({ scope: ['team', 'actor'], data: ['selected'] }))(
    createNextHttpContext({ headers: credentials }).req
  );
  const write = vi.fn(async () => {});
  const download = api.download(async (_req, _res, { scope, data }) => {
    assertExportScope(scope, ['team', 'actor']);
    expect(data).toEqual(['selected']);
    await write();
  });
  await expect(download(...request(ticket, { authorization: 'Bearer another-key' }))).rejects.toBe(
    DatasetErrEnum.archiveInvalidTicket
  );
  const [req, res] = request(ticket, credentials);
  req.query.selection = 'other';
  await download(req, res);
  expect(write).toHaveBeenCalledOnce();
});
