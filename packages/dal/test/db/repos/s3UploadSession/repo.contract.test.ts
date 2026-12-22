import { sql } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MAX_MULTIPART_PART_COUNT } from '@fastgpt/global/common/file/constants';
import { runTransactionalReadPair } from '@fastgpt/dal/db/base';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { isMongoUniqueConflictOnFields } from '@fastgpt/dal/db/mongo/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import {
  getOceanBaseExecutor,
  isOceanBaseUniqueConflictOnKey
} from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  explainCapturedOceanBaseQueries,
  getCurrentMongoServerTime,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { S3UploadSessionRepoToken } from '@fastgpt/dal/db/repos/s3UploadSession/repo';
import {
  CreateS3UploadSessionWriteSchema,
  S3UploadFileHintReadSchema,
  S3UploadPolicyReadSchema
} from '@fastgpt/dal/db/repos/s3UploadSession/repo.type';
import {
  S3UploadFileHintSourceSchema,
  S3UploadPolicyBaseSchema,
  UploadFileHintSchema
} from '@fastgpt/global/common/file/s3/type';
import {
  S3UploadSessionCollectionName,
  s3UploadSessionMongoCollection,
  type S3UploadSessionMongoDoc
} from '../../../../db/repos/s3UploadSession/mongo/schema';
import {
  S3_UPLOAD_SESSION_OCEANBASE_DDL,
  S3UploadSessionTableName,
  type S3UploadSessionDatabase
} from '../../../../db/repos/s3UploadSession/oceanbase/table';

const makeTokenHash = (seed: string) => seed.padEnd(64, '0').slice(0, 64);

const S3_UPLOAD_SESSION_EXPLAIN_PROJECTION = {
  _id: 1,
  tokenHash: 1,
  bucketName: 1,
  objectKey: 1,
  maxSize: 1,
  uploadPolicy: 1,
  fileHint: 1,
  metadata: 1,
  createTime: 1,
  expiresAt: 1,
  usedAt: 1,
  revokedAt: 1,
  multipart: 1,
  __dbNow: '$$NOW'
} as const;

const getCurrentServerNow = async (dialect: ContractBackendContext['dialect']): Promise<Date> => {
  if (dialect === 'mongo') {
    return getCurrentMongoServerTime(s3UploadSessionMongoCollection);
  }
  const db = getOceanBaseExecutor({ datasource: 'main' });
  const row = await db
    .selectNoFrom(() => sql<Date>`UTC_TIMESTAMP(3)`.as('db_now'))
    .executeTakeFirstOrThrow();
  return row.db_now;
};

describe('S3UploadSessionRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with CAS multipart columns and fg_ indexes', () => {
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `s3_upload_sessions`'
    );
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain('`upload_policy` JSON NOT NULL');
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain('`multipart_upload_id` VARCHAR(512) NULL');
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain('`multipart_status` VARCHAR(32) NULL');
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain('`multipart_completing_at` DATETIME(3) NULL');
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_s3_us_token_hash` (`token_hash`)'
    );
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain('KEY `fg_s3_us_expires_at` (`expires_at`)');
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain(
      'KEY `fg_s3_us_bucket_obj` (`bucket_name`, `object_key`)'
    );
    expect(S3_UPLOAD_SESSION_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('registers both mongo and oceanbase backends when OceanBase tables & DDLs are configured', () => {
    const backends = createContractBackends({
      mongoCollections: [s3UploadSessionMongoCollection],
      oceanBaseTables: [S3UploadSessionTableName],
      oceanBaseDdls: [S3_UPLOAD_SESSION_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles UTC_TIMESTAMP(3) TTL queries, JSON payload parsing, BIGINT coercion, and multipart CAS transitions (L0)', async () => {
    const now = new Date('2026-12-15T10:00:00.123Z');
    const expiresAt = new Date('2026-12-15T11:00:00.123Z');
    const validId = createEntityId();
    const validToken = makeTokenHash('l0valid');
    const corruptedToken = makeTokenHash('l0bad');
    const dupToken = makeTokenHash('l0dup');

    const { db, queries } = createMockOceanBaseKysely((q) => {
      const normalized = q.sql.toLowerCase();
      if (normalized.startsWith('insert into `s3_upload_sessions`')) {
        if (q.parameters.includes(dupToken)) {
          throw Object.assign(new Error("Duplicate entry for key 'fg_s3_us_token_hash'"), {
            code: 'ER_DUP_ENTRY',
            errno: 1062
          });
        }
        return { rows: [], numAffectedRows: 1n };
      }
      if (normalized === 'select utc_timestamp(3) as now_utc') {
        return { rows: [{ now_utc: now }] };
      }
      if (normalized.includes('where `token_hash` = ?')) {
        if (normalized.startsWith('update `s3_upload_sessions`')) {
          return { rows: [], numAffectedRows: 1n };
        }
        const token = q.parameters[0];
        if (token === corruptedToken) {
          return {
            rows: [
              {
                _id: 'bad-id',
                token_hash: corruptedToken,
                bucket_name: 'fastgpt-private',
                object_key: 'chat/bad.txt',
                max_size: '1024',
                upload_policy: JSON.stringify({ defaultContentType: 'text/plain' }),
                file_hint: null,
                metadata: null,
                create_time: now,
                expires_at: expiresAt,
                used_at: null,
                revoked_at: null,
                multipart_upload_id: null,
                multipart_part_size: null,
                multipart_total_size: null,
                multipart_status: null,
                multipart_completion_attempt_id: null,
                multipart_completing_at: null,
                multipart_completed_at: null,
                multipart_aborted_at: null
              }
            ]
          };
        }
        if (token === validToken) {
          return {
            rows: [
              {
                _id: validId,
                token_hash: validToken,
                bucket_name: 'fastgpt-private',
                object_key: 'chat/valid.txt',
                max_size: '2048',
                upload_policy: JSON.stringify({ defaultContentType: 'text/plain' }),
                file_hint: JSON.stringify({ filename: 'valid.txt' }),
                metadata: JSON.stringify({ customKey: 'v1' }),
                create_time: now,
                expires_at: expiresAt,
                used_at: null,
                revoked_at: null,
                multipart_upload_id: 'up-1',
                multipart_part_size: '512',
                multipart_total_size: '2048',
                multipart_status: 'active',
                multipart_completion_attempt_id: null,
                multipart_completing_at: null,
                multipart_completed_at: null,
                multipart_aborted_at: null
              }
            ]
          };
        }
        return { rows: [] };
      }
      if (normalized.startsWith('delete from `s3_upload_sessions`')) {
        return { rows: [], numAffectedRows: 3n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(S3UploadSessionRepoToken);

    const found = await repo.findByTokenHash({ tokenHash: validToken });
    expect(found?._id).toBe(validId);
    expect(found?.maxSize).toBe(2048);
    expect(found?.multipart?.partSize).toBe(512);
    expect(found?.multipart?.totalSize).toBe(2048);
    expect(found?.metadata).toEqual({ customKey: 'v1' });

    await expect(repo.findByTokenHash({ tokenHash: corruptedToken })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    expect(
      await repo.markMultipartCompleting({
        tokenHash: validToken,
        completionAttemptId: 'attempt-l0',
        leaseMs: 30_500
      })
    ).toBe('attempt-l0');
    expect(
      await repo.markMultipartCompleted({
        tokenHash: validToken,
        completionAttemptId: 'attempt-l0',
        completedAt: now
      })
    ).toBe(true);
    expect(
      await repo.markMultipartCompleteFailed({
        tokenHash: validToken,
        completionAttemptId: 'attempt-l0',
        abortedAt: now
      })
    ).toBe(true);
    expect(await repo.markMultipartAborted({ tokenHash: validToken, abortedAt: now })).toBe(true);
    expect(await repo.markUsed({ tokenHash: validToken, usedAt: now })).toBe(true);
    expect(await repo.revoke({ tokenHash: validToken, revokedAt: now })).toBe(true);
    expect(await repo.deleteExpiredBefore({ before: now, limit: 10 })).toBe(3);
    const serverTimeQueriesBefore = queries.filter(
      (q) => q.sql.toLowerCase() === 'select utc_timestamp(3) as now_utc'
    ).length;
    expect(await repo.deleteExpiredBefore({ limit: 10 })).toBe(3);
    expect(
      queries.filter((q) => q.sql.toLowerCase() === 'select utc_timestamp(3) as now_utc')
    ).toHaveLength(serverTimeQueriesBefore + 1);
    const lastDeleteQuery = queries.at(-1);
    expect(lastDeleteQuery?.sql.toLowerCase()).toContain('delete from `s3_upload_sessions`');
    expect(lastDeleteQuery?.parameters[0]).toEqual(now);

    await expect(
      repo.create({
        data: {
          tokenHash: dupToken,
          bucketName: 'fastgpt-private',
          objectKey: 'chat/dup.txt',
          maxSize: 1024,
          uploadPolicy: { defaultContentType: 'text/plain' },
          expiresAt
        }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    const casQuery = queries.find((q) =>
      q.sql.includes(
        'DATE_SUB(DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? SECOND), INTERVAL ? MICROSECOND)'
      )
    );
    expect(casQuery).toBeDefined();
    expect(casQuery?.sql).toContain('`expires_at` > UTC_TIMESTAMP(3)');
    expect(casQuery?.parameters).toContain(30);
    expect(casQuery?.parameters).toContain(500_000);
    const allSql = queries.map((q) => q.sql).join('\n');
    expect(allSql).toContain('UTC_TIMESTAMP(3)');
    expect(allSql).not.toContain('NOW(');
  });
});

describe('S3UploadSessionRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [s3UploadSessionMongoCollection],
    oceanBaseTables: [S3UploadSessionTableName],
    oceanBaseDdls: [S3_UPLOAD_SESSION_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(S3UploadSessionRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 60_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      it('normalizes IDs, preserves uploadPolicy/fileHint/metadata dynamic keys/multipart, handles legacy nulls, and enforces strict writes', async () => {
        const explicitId = createEntityId();
        const createTime = new Date('2026-12-01T08:00:00.123Z');
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const tokenHash = makeTokenHash('crud1');

        const created = await repo.create({
          data: {
            _id: explicitId.toUpperCase(),
            tokenHash,
            bucketName: 'fastgpt-private',
            objectKey: 'dataset/team-1/report.pdf',
            maxSize: 50 * 1024 * 1024,
            uploadPolicy: {
              defaultContentType: 'application/pdf',
              allowedExtensions: ['.pdf'],
              extensionRules: [{ extension: '.pdf', source: 'builtin', verification: 'content' }],
              allowedMimeTypes: ['application/pdf'],
              fallbackExtension: '.pdf',
              allowMissingExtension: false,
              allowAnyFileType: true,
              textFallbackExtension: '.txt'
            },
            fileHint: {
              filename: 'report.pdf',
              contentType: 'application/pdf',
              declaredExtension: '.pdf',
              declaredFilename: '季度报告.pdf',
              source: 'local-file',
              size: 1024
            },
            metadata: {
              originFilename: 'report.pdf',
              fastgptMultipartMarker: 'marker-uuid-1',
              customMetaAlpha: 'value-alpha',
              customMetaBeta: 'value-beta'
            },
            createTime,
            expiresAt,
            multipart: {
              uploadId: 'upload-1',
              partSize: 8 * 1024 * 1024,
              totalSize: 16 * 1024 * 1024,
              status: 'active'
            }
          }
        });

        expect(created).toEqual({
          _id: explicitId,
          tokenHash,
          bucketName: 'fastgpt-private',
          objectKey: 'dataset/team-1/report.pdf',
          maxSize: 50 * 1024 * 1024,
          uploadPolicy: {
            defaultContentType: 'application/pdf',
            allowedExtensions: ['.pdf'],
            extensionRules: [{ extension: '.pdf', source: 'builtin', verification: 'content' }],
            allowedMimeTypes: ['application/pdf'],
            fallbackExtension: '.pdf',
            allowMissingExtension: false,
            allowAnyFileType: true,
            textFallbackExtension: '.txt'
          },
          fileHint: {
            filename: 'report.pdf',
            contentType: 'application/pdf',
            declaredExtension: '.pdf',
            declaredFilename: '季度报告.pdf',
            source: 'local-file',
            size: 1024
          },
          metadata: {
            originFilename: 'report.pdf',
            fastgptMultipartMarker: 'marker-uuid-1',
            customMetaAlpha: 'value-alpha',
            customMetaBeta: 'value-beta'
          },
          createTime,
          expiresAt,
          usedAt: undefined,
          revokedAt: undefined,
          multipart: {
            uploadId: 'upload-1',
            partSize: 8 * 1024 * 1024,
            totalSize: 16 * 1024 * 1024,
            status: 'active',
            completionAttemptId: undefined,
            completingAt: undefined,
            completedAt: undefined,
            abortedAt: undefined
          }
        });

        // 省略 createTime 时自动补齐当前 Date，支持 useReadReplica 读取，空 tokenHash 返回 null
        const minimal = await repo.create({
          data: {
            tokenHash: makeTokenHash('minimal1'),
            bucketName: 'fastgpt-private',
            objectKey: 'chat/minimal.txt',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'text/plain' },
            expiresAt
          }
        });
        expect(minimal._id).toMatch(/^[0-9a-f]{24}$/);
        expect(minimal.createTime).toBeInstanceOf(Date);
        expect(
          await repo.findByTokenHash({ tokenHash: minimal.tokenHash, useReadReplica: true })
        ).toEqual(minimal);
        expect(minimal.metadata).toBeUndefined();
        expect(await repo.findByTokenHash({ tokenHash: '' })).toBeNull();
        expect(await repo.findByTokenHash({ tokenHash: makeTokenHash('missing') })).toBeNull();

        // 空 metadata: {} 与缺省在 Mongo 和 OceanBase 下均保持 create/findByTokenHash 返回 undefined 且落库省略/NULL，非空键完整保留。
        const emptyMetaHash = makeTokenHash('empty-meta');
        const createdEmptyMeta = await repo.create({
          data: {
            tokenHash: emptyMetaHash,
            bucketName: 'fastgpt-private',
            objectKey: 'chat/empty-meta.txt',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'text/plain' },
            metadata: {},
            expiresAt
          }
        });
        expect(createdEmptyMeta.metadata).toBeUndefined();
        const readBackEmptyMeta = await repo.findByTokenHash({ tokenHash: emptyMetaHash });
        expect(readBackEmptyMeta).not.toBeNull();
        expect(readBackEmptyMeta!.metadata).toBeUndefined();
        if (ctx.dialect === 'mongo') {
          const rawEmptyMetaDoc = await getDbRuntime()
            .bindMongoModel<
              S3UploadSessionMongoDoc,
              Model<S3UploadSessionMongoDoc>
            >(s3UploadSessionMongoCollection)
            .collection.findOne({ tokenHash: emptyMetaHash });
          expect(rawEmptyMetaDoc).not.toBeNull();
          expect(rawEmptyMetaDoc!.metadata).toBeUndefined();
        } else {
          const rawEmptyMetaRow = await getOceanBaseExecutor<S3UploadSessionDatabase>({
            datasource: 'main'
          })
            .selectFrom(S3UploadSessionTableName)
            .select(['metadata'])
            .where('token_hash', '=', emptyMetaHash)
            .executeTakeFirstOrThrow();
          expect(rawEmptyMetaRow.metadata).toBeNull();
        }

        const nonEmptyMetaHash = makeTokenHash('non-empty-meta');
        const createdNonEmptyMeta = await repo.create({
          data: {
            tokenHash: nonEmptyMetaHash,
            bucketName: 'fastgpt-private',
            objectKey: 'chat/non-empty-meta.txt',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'text/plain' },
            metadata: { source: 'web' },
            expiresAt
          }
        });
        expect(createdNonEmptyMeta.metadata).toEqual({ source: 'web' });
        const readBackNonEmptyMeta = await repo.findByTokenHash({ tokenHash: nonEmptyMetaHash });
        expect(readBackNonEmptyMeta?.metadata).toEqual({ source: 'web' });

        // markUsed / revoke 支持幂等更新，未知 tokenHash 返回 false
        const usedAt = new Date('2026-12-01T08:10:00.000Z');
        const revokedAt = new Date('2026-12-01T08:15:00.000Z');
        expect(await repo.markUsed({ tokenHash: minimal.tokenHash, usedAt })).toBe(true);
        expect(await repo.markUsed({ tokenHash: minimal.tokenHash, usedAt })).toBe(true);
        expect(await repo.markUsed({ tokenHash: makeTokenHash('missing'), usedAt })).toBe(false);
        expect(await repo.revoke({ tokenHash: minimal.tokenHash, revokedAt })).toBe(true);
        expect(await repo.revoke({ tokenHash: minimal.tokenHash, revokedAt })).toBe(true);
        expect(await repo.revoke({ tokenHash: makeTokenHash('missing'), revokedAt })).toBe(false);

        const updatedMinimal = await repo.findByTokenHash({ tokenHash: minimal.tokenHash });
        expect(updatedMinimal?.usedAt).toEqual(usedAt);
        expect(updatedMinimal?.revokedAt).toEqual(revokedAt);

        // 历史原始行携带 null 可选字段及嵌套 null 时安全归一化为 undefined。
        const legacyId = createEntityId();
        const legacyHash = makeTokenHash('legacy1');
        const legacyCreateTime = new Date('2026-12-01T07:00:00.000Z');
        const legacyUploadPolicy = {
          defaultContentType: 'text/plain',
          allowedExtensions: null,
          extensionRules: [{ extension: '.txt', source: null, verification: null }],
          allowedMimeTypes: null,
          fallbackExtension: null,
          allowMissingExtension: null,
          allowAnyFileType: null,
          textFallbackExtension: null
        };
        const legacyFileHint = {
          filename: 'legacy.txt',
          contentType: null,
          declaredExtension: null,
          declaredFilename: null,
          source: null,
          size: null
        };
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: S3UploadSessionCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyId),
                  tokenHash: legacyHash,
                  bucketName: 'fastgpt-private',
                  objectKey: 'chat/legacy.txt',
                  maxSize: 2048,
                  uploadPolicy: legacyUploadPolicy,
                  fileHint: legacyFileHint,
                  metadata: null,
                  createTime: legacyCreateTime,
                  expiresAt,
                  usedAt: null,
                  revokedAt: null,
                  multipart: null,
                  __v: 0
                }
              }
            : {
                table: S3UploadSessionTableName,
                row: {
                  _id: legacyId,
                  token_hash: legacyHash,
                  bucket_name: 'fastgpt-private',
                  object_key: 'chat/legacy.txt',
                  max_size: 2048,
                  upload_policy: JSON.stringify(legacyUploadPolicy),
                  file_hint: JSON.stringify(legacyFileHint),
                  metadata: null,
                  create_time: legacyCreateTime,
                  expires_at: expiresAt,
                  used_at: null,
                  revoked_at: null,
                  multipart_upload_id: null,
                  multipart_part_size: null,
                  multipart_total_size: null,
                  multipart_status: null,
                  multipart_completion_attempt_id: null,
                  multipart_completing_at: null,
                  multipart_completed_at: null,
                  multipart_aborted_at: null
                }
              }
        );
        expect(await repo.findByTokenHash({ tokenHash: legacyHash })).toEqual({
          _id: legacyId,
          tokenHash: legacyHash,
          bucketName: 'fastgpt-private',
          objectKey: 'chat/legacy.txt',
          maxSize: 2048,
          uploadPolicy: {
            defaultContentType: 'text/plain',
            allowedExtensions: undefined,
            extensionRules: [{ extension: '.txt', source: undefined, verification: undefined }],
            allowedMimeTypes: undefined,
            fallbackExtension: undefined,
            allowMissingExtension: undefined,
            allowAnyFileType: undefined,
            textFallbackExtension: undefined
          },
          fileHint: {
            filename: 'legacy.txt',
            contentType: undefined,
            declaredExtension: undefined,
            declaredFilename: undefined,
            source: undefined,
            size: undefined
          },
          metadata: undefined,
          createTime: legacyCreateTime,
          expiresAt,
          usedAt: undefined,
          revokedAt: undefined,
          multipart: undefined
        });

        // 写契约拦截非法入参（超分片数、multipart totalSize > maxSize、非正 maxSize、非法日期）
        await expect(
          repo.create({
            data: {
              tokenHash: makeTokenHash('badsize'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/bad.txt',
              maxSize: 0,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              tokenHash: makeTokenHash('badmultipartsize'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/bad-mp.bin',
              maxSize: 100,
              uploadPolicy: { defaultContentType: 'application/octet-stream' },
              expiresAt,
              multipart: {
                uploadId: 'u-bad',
                partSize: 50,
                totalSize: 101,
                status: 'active'
              }
            }
          })
        ).rejects.toThrow(/exceeds maxSize/);
        await expect(
          repo.create({
            data: {
              tokenHash: makeTokenHash('badpartcount'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/bad-parts.bin',
              maxSize: MAX_MULTIPART_PART_COUNT + 1,
              uploadPolicy: { defaultContentType: 'application/octet-stream' },
              expiresAt,
              multipart: {
                uploadId: 'u-bad-parts',
                partSize: 1,
                totalSize: MAX_MULTIPART_PART_COUNT + 1,
                status: 'active'
              }
            }
          })
        ).rejects.toThrow(/cannot exceed/);
        await expect(
          repo.create({
            data: {
              tokenHash: makeTokenHash('badexp'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/bad-exp.txt',
              maxSize: 100,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt: new Date(Number.NaN)
            }
          })
        ).rejects.toThrow();
      });

      it('fails fast on corrupted single rows (DbRecordCorruptedError) and derives policy/fileHint schemas from @fastgpt/global', async () => {
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
        // 验证全局共享基座、读写派生与新建写契约保持同一字段枚举来源。
        expect(Object.keys(S3UploadPolicyBaseSchema.shape)).toEqual(
          Object.keys(S3UploadPolicyReadSchema.shape)
        );
        expect(Object.keys(UploadFileHintSchema.shape)).toEqual(
          Object.keys(S3UploadFileHintReadSchema.shape)
        );
        expect(
          CreateS3UploadSessionWriteSchema.shape.uploadPolicy.parse({
            defaultContentType: 'text/plain',
            allowedExtensions: ['.txt']
          })
        ).toEqual({
          defaultContentType: 'text/plain',
          allowedExtensions: ['.txt']
        });
        expect(
          S3UploadFileHintSourceSchema.options.every(
            (source) => UploadFileHintSchema.safeParse({ filename: 'doc.txt', source }).success
          )
        ).toBe(true);

        if (ctx.dialect === 'mongo') {
          const mongoCorruptedFixtures: Array<{
            tokenHash: string;
            row: Record<string, unknown>;
          }> = [
            {
              tokenHash: makeTokenHash('badcreatetime'),
              row: {
                tokenHash: makeTokenHash('badcreatetime'),
                bucketName: 'fastgpt-private',
                objectKey: 'chat/corrupt-1.txt',
                maxSize: 1024,
                uploadPolicy: { defaultContentType: 'text/plain' },
                createTime: null,
                expiresAt
              }
            },
            {
              tokenHash: makeTokenHash('badstringdate'),
              row: {
                tokenHash: makeTokenHash('badstringdate'),
                bucketName: 'fastgpt-private',
                objectKey: 'chat/corrupt-2.txt',
                maxSize: 1024,
                uploadPolicy: { defaultContentType: 'text/plain' },
                createTime: now,
                expiresAt: expiresAt.toISOString()
              }
            },
            {
              tokenHash: makeTokenHash('badusedat'),
              row: {
                tokenHash: makeTokenHash('badusedat'),
                bucketName: 'fastgpt-private',
                objectKey: 'chat/corrupt-3.txt',
                maxSize: 1024,
                uploadPolicy: { defaultContentType: 'text/plain' },
                createTime: now,
                expiresAt,
                usedAt: '2026-12-01T00:00:00.000Z'
              }
            },
            {
              tokenHash: makeTokenHash('badmultipartstatus'),
              row: {
                tokenHash: makeTokenHash('badmultipartstatus'),
                bucketName: 'fastgpt-private',
                objectKey: 'chat/corrupt-4.txt',
                maxSize: 1024,
                uploadPolicy: { defaultContentType: 'text/plain' },
                createTime: now,
                expiresAt,
                multipart: {
                  uploadId: 'u-corrupt',
                  partSize: 512,
                  totalSize: 1024,
                  status: 'unknown_status'
                }
              }
            }
          ];

          for (const fixture of mongoCorruptedFixtures) {
            await ctx.insertRawRow({
              table: S3UploadSessionCollectionName,
              row: {
                _id: new Types.ObjectId(),
                ...fixture.row
              }
            });

            await expect(
              repo.findByTokenHash({ tokenHash: fixture.tokenHash })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          }
        } else {
          const obCorruptedFixtures: Array<{ tokenHash: string; row: Record<string, unknown> }> = [
            {
              tokenHash: makeTokenHash('obbadentityid'),
              row: {
                _id: 'corrupted-entity-id',
                token_hash: makeTokenHash('obbadentityid'),
                bucket_name: 'fastgpt-private',
                object_key: 'chat/ob-corrupt-1.txt',
                max_size: 1024,
                upload_policy: JSON.stringify({ defaultContentType: 'text/plain' }),
                file_hint: null,
                metadata: null,
                create_time: now,
                expires_at: expiresAt,
                used_at: null,
                revoked_at: null
              }
            },
            {
              tokenHash: makeTokenHash('obbadmaxsize'),
              row: {
                _id: createEntityId(),
                token_hash: makeTokenHash('obbadmaxsize'),
                bucket_name: 'fastgpt-private',
                object_key: 'chat/ob-corrupt-2.txt',
                max_size: 0,
                upload_policy: JSON.stringify({ defaultContentType: 'text/plain' }),
                file_hint: null,
                metadata: null,
                create_time: now,
                expires_at: expiresAt,
                used_at: null,
                revoked_at: null
              }
            },
            {
              tokenHash: makeTokenHash('obbadmpstatus'),
              row: {
                _id: createEntityId(),
                token_hash: makeTokenHash('obbadmpstatus'),
                bucket_name: 'fastgpt-private',
                object_key: 'chat/ob-corrupt-3.txt',
                max_size: 1024,
                upload_policy: JSON.stringify({ defaultContentType: 'text/plain' }),
                file_hint: null,
                metadata: null,
                create_time: now,
                expires_at: expiresAt,
                used_at: null,
                revoked_at: null,
                multipart_upload_id: 'u-corrupt',
                multipart_part_size: 512,
                multipart_total_size: 1024,
                multipart_status: 'unknown_status'
              }
            },
            {
              tokenHash: makeTokenHash('obbadpolicytype'),
              row: {
                _id: createEntityId(),
                token_hash: makeTokenHash('obbadpolicytype'),
                bucket_name: 'fastgpt-private',
                object_key: 'chat/ob-corrupt-4.txt',
                max_size: 1024,
                upload_policy: JSON.stringify('corrupted-policy'),
                file_hint: null,
                metadata: null,
                create_time: now,
                expires_at: expiresAt,
                used_at: null,
                revoked_at: null
              }
            }
          ];

          for (const fixture of obCorruptedFixtures) {
            await ctx.insertRawRow({
              table: S3UploadSessionTableName,
              row: fixture.row
            });

            await expect(
              repo.findByTokenHash({ tokenHash: fixture.tokenHash })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          }
        }

        // 跨版本未知规则来源与文件提示来源在读路径安全归约为 undefined，未知安全校验模式仍 fail-closed 抛错。
        const futureSourceToken = makeTokenHash('futuresource');
        const futureUploadPolicy = {
          defaultContentType: 'text/plain',
          extensionRules: [{ extension: '.txt', source: 'future-plugin', verification: 'text' }]
        };
        const futureFileHint = {
          filename: 'future-source.txt',
          source: 'future-origin'
        };
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: S3UploadSessionCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  tokenHash: futureSourceToken,
                  bucketName: 'fastgpt-private',
                  objectKey: 'chat/future-source.txt',
                  maxSize: 1024,
                  uploadPolicy: futureUploadPolicy,
                  fileHint: futureFileHint,
                  createTime: now,
                  expiresAt
                }
              }
            : {
                table: S3UploadSessionTableName,
                row: {
                  _id: createEntityId(),
                  token_hash: futureSourceToken,
                  bucket_name: 'fastgpt-private',
                  object_key: 'chat/future-source.txt',
                  max_size: 1024,
                  upload_policy: JSON.stringify(futureUploadPolicy),
                  file_hint: JSON.stringify(futureFileHint),
                  metadata: null,
                  create_time: now,
                  expires_at: expiresAt,
                  used_at: null,
                  revoked_at: null
                }
              }
        );
        const futureSourceDoc = await repo.findByTokenHash({ tokenHash: futureSourceToken });
        expect(futureSourceDoc).not.toBeNull();
        expect(futureSourceDoc!.uploadPolicy.extensionRules).toEqual([
          { extension: '.txt', verification: 'text' }
        ]);
        expect(futureSourceDoc!.uploadPolicy.extensionRules?.[0]?.source).toBeUndefined();
        expect(futureSourceDoc!.fileHint).toEqual({ filename: 'future-source.txt' });
        expect(futureSourceDoc!.fileHint?.source).toBeUndefined();

        // 写路径创建契约必须拒绝同样的未知来源，分别单字段替换并确认零写入
        const validCreateInput = {
          tokenHash: makeTokenHash('validsrcwrite'),
          bucketName: 'fastgpt-private',
          objectKey: 'chat/valid-source.txt',
          maxSize: 1024,
          uploadPolicy: {
            defaultContentType: 'text/plain',
            extensionRules: [
              { extension: '.txt', source: 'builtin' as const, verification: 'text' as const }
            ]
          },
          fileHint: {
            filename: 'valid-source.txt',
            source: 'local-file' as const
          },
          createTime: now,
          expiresAt
        };
        expect(CreateS3UploadSessionWriteSchema.safeParse(validCreateInput).success).toBe(true);

        const badRuleSourceToken = makeTokenHash('badrulesource');
        const badRuleSourceInput = {
          ...validCreateInput,
          tokenHash: badRuleSourceToken,
          uploadPolicy: {
            ...validCreateInput.uploadPolicy,
            extensionRules: [
              { extension: '.txt', source: 'future-plugin', verification: 'text' as const }
            ]
          }
        };
        const badRuleSourceParsed = CreateS3UploadSessionWriteSchema.safeParse(badRuleSourceInput);
        expect(badRuleSourceParsed.success).toBe(false);
        if (!badRuleSourceParsed.success) {
          expect(badRuleSourceParsed.error.issues[0]).toMatchObject({
            code: 'invalid_value',
            path: ['uploadPolicy', 'extensionRules', 0, 'source']
          });
        }
        await expect(
          Reflect.apply(repo.create, repo, [{ data: badRuleSourceInput }])
        ).rejects.toThrow();
        expect(await repo.findByTokenHash({ tokenHash: badRuleSourceToken })).toBeNull();

        const badHintSourceToken = makeTokenHash('badhintsource');
        const badHintSourceInput = {
          ...validCreateInput,
          tokenHash: badHintSourceToken,
          fileHint: {
            ...validCreateInput.fileHint,
            source: 'future-origin'
          }
        };
        const badHintSourceParsed = CreateS3UploadSessionWriteSchema.safeParse(badHintSourceInput);
        expect(badHintSourceParsed.success).toBe(false);
        if (!badHintSourceParsed.success) {
          expect(badHintSourceParsed.error.issues[0]).toMatchObject({
            code: 'invalid_value',
            path: ['fileHint', 'source']
          });
        }
        await expect(
          Reflect.apply(repo.create, repo, [{ data: badHintSourceInput }])
        ).rejects.toThrow();
        expect(await repo.findByTokenHash({ tokenHash: badHintSourceToken })).toBeNull();

        const badVerificationToken = makeTokenHash('badverification');
        const badVerificationPolicy = {
          defaultContentType: 'text/plain',
          extensionRules: [{ extension: '.txt', verification: 'future-scan' }]
        };
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: S3UploadSessionCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  tokenHash: badVerificationToken,
                  bucketName: 'fastgpt-private',
                  objectKey: 'chat/bad-verify.txt',
                  maxSize: 1024,
                  uploadPolicy: badVerificationPolicy,
                  createTime: now,
                  expiresAt
                }
              }
            : {
                table: S3UploadSessionTableName,
                row: {
                  _id: createEntityId(),
                  token_hash: badVerificationToken,
                  bucket_name: 'fastgpt-private',
                  object_key: 'chat/bad-verify.txt',
                  max_size: 1024,
                  upload_policy: JSON.stringify(badVerificationPolicy),
                  file_hint: null,
                  metadata: null,
                  create_time: now,
                  expires_at: expiresAt,
                  used_at: null,
                  revoked_at: null
                }
              }
        );
        await expect(
          repo.findByTokenHash({ tokenHash: badVerificationToken })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 已过期会话（expiresAt <= dbNow）即使尚未被后台 TTL 清扫也必须立即拦截返回 null，且未过期会话正常返回
        const serverNow = await getCurrentServerNow(ctx.dialect);
        const expiredHash = makeTokenHash('inlinettlexpired');
        const activeHash = makeTokenHash('inlinettlactive');
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: S3UploadSessionCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  tokenHash: expiredHash,
                  bucketName: 'fastgpt-private',
                  objectKey: 'chat/expired.txt',
                  maxSize: 1024,
                  uploadPolicy: { defaultContentType: 'text/plain' },
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiresAt: new Date(serverNow.getTime() - 1_500)
                }
              }
            : {
                table: S3UploadSessionTableName,
                row: {
                  _id: createEntityId(),
                  token_hash: expiredHash,
                  bucket_name: 'fastgpt-private',
                  object_key: 'chat/expired.txt',
                  max_size: 1024,
                  upload_policy: JSON.stringify({ defaultContentType: 'text/plain' }),
                  file_hint: null,
                  metadata: null,
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expires_at: new Date(serverNow.getTime() - 1_500),
                  used_at: null,
                  revoked_at: null
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: S3UploadSessionCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  tokenHash: activeHash,
                  bucketName: 'fastgpt-private',
                  objectKey: 'chat/active.txt',
                  maxSize: 1024,
                  uploadPolicy: { defaultContentType: 'text/plain' },
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiresAt: new Date(serverNow.getTime() + 60 * 60 * 1000)
                }
              }
            : {
                table: S3UploadSessionTableName,
                row: {
                  _id: createEntityId(),
                  token_hash: activeHash,
                  bucket_name: 'fastgpt-private',
                  object_key: 'chat/active.txt',
                  max_size: 1024,
                  upload_policy: JSON.stringify({ defaultContentType: 'text/plain' }),
                  file_hint: null,
                  metadata: null,
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expires_at: new Date(serverNow.getTime() + 60 * 60 * 1000),
                  used_at: null,
                  revoked_at: null
                }
              }
        );
        expect(await repo.findByTokenHash({ tokenHash: expiredHash })).toBeNull();
        expect((await repo.findByTokenHash({ tokenHash: activeHash }))?.tokenHash).toBe(activeHash);
      });

      it('maps duplicate tokenHash and _id conflicts (non-tx and active-tx) to DbUniqueConflictError without reusing aborted tx', async () => {
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const dupId = createEntityId();
        const dupTokenHash = makeTokenHash('duphash');

        await repo.create({
          data: {
            _id: dupId,
            tokenHash: dupTokenHash,
            bucketName: 'fastgpt-private',
            objectKey: 'chat/dup-1.txt',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'text/plain' },
            expiresAt
          }
        });

        // 1. 业务唯一键 tokenHash 冲突
        let tokenConflict: unknown;
        try {
          await repo.create({
            data: {
              tokenHash: dupTokenHash,
              bucketName: 'fastgpt-private',
              objectKey: 'chat/dup-2.txt',
              maxSize: 1024,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt
            }
          });
        } catch (error) {
          tokenConflict = error;
        }
        expect(tokenConflict).toBeInstanceOf(DbUniqueConflictError);
        if (ctx.dialect === 'mongo') {
          expect(
            isMongoUniqueConflictOnFields({ error: tokenConflict, fields: ['tokenHash'] })
          ).toBe(true);
        } else {
          expect(
            isOceanBaseUniqueConflictOnKey({
              error: tokenConflict,
              table: S3UploadSessionTableName,
              keyNames: ['fg_s3_us_token_hash']
            })
          ).toBe(true);
        }

        // 2. 主键 _id 冲突
        let idConflict: unknown;
        try {
          await repo.create({
            data: {
              _id: dupId,
              tokenHash: makeTokenHash('distincthash'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/dup-3.txt',
              maxSize: 1024,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt
            }
          });
        } catch (error) {
          idConflict = error;
        }
        expect(idConflict).toBeInstanceOf(DbUniqueConflictError);
        if (ctx.dialect === 'mongo') {
          expect(isMongoUniqueConflictOnFields({ error: idConflict, fields: ['_id'] })).toBe(true);
        } else {
          expect(
            isOceanBaseUniqueConflictOnKey({
              error: idConflict,
              table: S3UploadSessionTableName,
              keyNames: ['PRIMARY']
            })
          ).toBe(true);
        }

        // 3. 活跃事务内触发 E11000（直接中止服务端事务）：不复用已中止 tx，直接映射 DbUniqueConflictError 并回滚前序写入
        const preConflictHash = makeTokenHash('txpreconflict');
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                tokenHash: preConflictHash,
                bucketName: 'fastgpt-private',
                objectKey: 'chat/tx-pre.txt',
                maxSize: 1024,
                uploadPolicy: { defaultContentType: 'text/plain' },
                expiresAt
              },
              tx
            });
            await repo.create({
              data: {
                tokenHash: dupTokenHash,
                bucketName: 'fastgpt-private',
                objectKey: 'chat/tx-dup.txt',
                maxSize: 1024,
                uploadPolicy: { defaultContentType: 'text/plain' },
                expiresAt
              },
              tx
            });
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        expect(await repo.findByTokenHash({ tokenHash: preConflictHash })).toBeNull();
      });

      it('enforces atomic multipart CAS transitions using DB server lease clock, fences stale attempts, and heals missing/null/corrupted completingAt', async () => {
        const leaseMs = 5 * 60 * 1000;
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const setCompletingAt = async (tokenHash: string, targetDate: Date) => {
          if (ctx.dialect === 'mongo') {
            const rawCollection = getDbRuntime().bindMongoModel<
              S3UploadSessionMongoDoc,
              Model<S3UploadSessionMongoDoc>
            >(s3UploadSessionMongoCollection).collection;
            await rawCollection.updateOne(
              { tokenHash },
              { $set: { 'multipart.completingAt': targetDate } }
            );
            return;
          }
          await getOceanBaseExecutor<S3UploadSessionDatabase>({ datasource: 'main' })
            .updateTable(S3UploadSessionTableName)
            .set({ multipart_completing_at: targetDate })
            .where('token_hash', '=', tokenHash)
            .execute();
        };

        // 1. 并发抢占 active -> completing：仅 1 个 contender 胜出，completingAt 由服务端时钟写入
        const raceHash = makeTokenHash('casrace');
        await repo.create({
          data: {
            tokenHash: raceHash,
            bucketName: 'fastgpt-private',
            objectKey: 'dataset/team-1/race.bin',
            maxSize: 100 * 1024 * 1024,
            uploadPolicy: { defaultContentType: 'application/octet-stream' },
            expiresAt,
            multipart: {
              uploadId: 'upload-race',
              partSize: 8 * 1024 * 1024,
              totalSize: 32 * 1024 * 1024,
              status: 'active'
            }
          }
        });

        const beforeAcquireServerTime = await getCurrentServerNow(ctx.dialect);
        const raceResults = await Promise.all(
          Array.from({ length: 5 }, (_, index) =>
            repo.markMultipartCompleting({
              tokenHash: raceHash,
              completionAttemptId: `attempt-race-${index}`
            })
          )
        );
        const afterAcquireServerTime = await getCurrentServerNow(ctx.dialect);
        const winners = raceResults.filter((id): id is string => id !== null);
        expect(winners).toHaveLength(1);
        const winningAttemptId = winners[0]!;

        const acquiredSession = await repo.findByTokenHash({ tokenHash: raceHash });
        expect(acquiredSession?.multipart?.completingAt).toBeInstanceOf(Date);
        expect(acquiredSession!.multipart!.completingAt!.getTime()).toBeGreaterThanOrEqual(
          beforeAcquireServerTime.getTime() - 1_000
        );
        expect(acquiredSession!.multipart!.completingAt!.getTime()).toBeLessThanOrEqual(
          afterAcquireServerTime.getTime() + 1_000
        );

        // 未传 leaseMs 或租约未到期（距到期仍余 5s）均不可抢占
        expect(
          await repo.markMultipartCompleting({
            tokenHash: raceHash,
            completionAttemptId: 'attempt-no-lease'
          })
        ).toBeNull();
        const serverNowNearExpiry = await getCurrentServerNow(ctx.dialect);
        await setCompletingAt(
          raceHash,
          new Date(serverNowNearExpiry.getTime() - (leaseMs - 5_000))
        );
        expect(
          await repo.markMultipartCompleting({
            tokenHash: raceHash,
            completionAttemptId: 'attempt-before-expiry',
            leaseMs
          })
        ).toBeNull();

        // 租约到期（completingAt <= dbNow - leaseMs）可原子抢占，使用字面值保护 `$` 前缀 token，旧 attempt 立即失效
        await setCompletingAt(
          raceHash,
          new Date(serverNowNearExpiry.getTime() - (leaseMs + 2_000))
        );
        const beforeReclaimServerTime = await getCurrentServerNow(ctx.dialect);
        const reclaimedAttemptId = await repo.markMultipartCompleting({
          tokenHash: raceHash,
          completionAttemptId: '$attempt-reclaimed',
          leaseMs
        });
        expect(reclaimedAttemptId).toBe('$attempt-reclaimed');
        const reclaimedSession = await repo.findByTokenHash({ tokenHash: raceHash });
        expect(reclaimedSession?.multipart?.completionAttemptId).toBe('$attempt-reclaimed');
        expect(reclaimedSession!.multipart!.completingAt!.getTime()).toBeGreaterThanOrEqual(
          beforeReclaimServerTime.getTime() - 1_000
        );

        const now = new Date();
        expect(
          await repo.markMultipartCompleted({
            tokenHash: raceHash,
            completionAttemptId: winningAttemptId,
            completedAt: now
          })
        ).toBe(false);
        expect(
          await repo.markMultipartCompleteFailed({
            tokenHash: raceHash,
            completionAttemptId: winningAttemptId,
            abortedAt: now
          })
        ).toBe(false);

        const completedAt = new Date(now.getTime() + 1_000);
        expect(
          await repo.markMultipartCompleted({
            tokenHash: raceHash,
            completionAttemptId: '$attempt-reclaimed',
            completedAt
          })
        ).toBe(true);

        // 终态 completed 不可再流转为 completing / aborted / completed
        expect(
          await repo.markMultipartCompleting({
            tokenHash: raceHash,
            completionAttemptId: 'attempt-after-complete',
            leaseMs: 1
          })
        ).toBeNull();
        expect(
          await repo.markMultipartAborted({ tokenHash: raceHash, abortedAt: completedAt })
        ).toBe(false);
        expect(
          await repo.markMultipartCompleted({
            tokenHash: raceHash,
            completionAttemptId: '$attempt-reclaimed',
            completedAt
          })
        ).toBe(false);

        const completedSession = await repo.findByTokenHash({ tokenHash: raceHash });
        expect(completedSession?.multipart).toMatchObject({
          status: 'completed',
          completionAttemptId: '$attempt-reclaimed',
          completingAt: reclaimedSession!.multipart!.completingAt,
          completedAt
        });

        // 2. 缺失、null 或损坏/超期 completingAt 在传入 leaseMs 时必须可抢占并由服务端时钟原地自愈
        const orphanVariants =
          ctx.dialect === 'mongo'
            ? (['missing', 'null', 'string'] as const)
            : (['null', 'stale'] as const);
        for (const variant of orphanVariants) {
          const orphanHash = makeTokenHash(`orphan${variant}`);
          await ctx.insertRawRow(
            ctx.dialect === 'mongo'
              ? {
                  table: S3UploadSessionCollectionName,
                  row: {
                    _id: new Types.ObjectId(),
                    tokenHash: orphanHash,
                    bucketName: 'fastgpt-private',
                    objectKey: `dataset/team-1/orphan-${variant}.bin`,
                    maxSize: 1024,
                    uploadPolicy: { defaultContentType: 'application/octet-stream' },
                    createTime: now,
                    expiresAt,
                    multipart: {
                      uploadId: `upload-orphan-${variant}`,
                      partSize: 512,
                      totalSize: 1024,
                      status: 'completing',
                      completionAttemptId: 'crashed-attempt',
                      ...(variant === 'null'
                        ? { completingAt: null }
                        : variant === 'string'
                          ? { completingAt: '2020-01-01T00:00:00.000Z' }
                          : {})
                    }
                  }
                }
              : {
                  table: S3UploadSessionTableName,
                  row: {
                    _id: createEntityId(),
                    token_hash: orphanHash,
                    bucket_name: 'fastgpt-private',
                    object_key: `dataset/team-1/orphan-${variant}.bin`,
                    max_size: 1024,
                    upload_policy: JSON.stringify({
                      defaultContentType: 'application/octet-stream'
                    }),
                    file_hint: null,
                    metadata: null,
                    create_time: now,
                    expires_at: expiresAt,
                    used_at: null,
                    revoked_at: null,
                    multipart_upload_id: `upload-orphan-${variant}`,
                    multipart_part_size: 512,
                    multipart_total_size: 1024,
                    multipart_status: 'completing',
                    multipart_completion_attempt_id: 'crashed-attempt',
                    multipart_completing_at:
                      variant === 'stale' ? new Date('2020-01-01T00:00:00.000Z') : null,
                    multipart_completed_at: null,
                    multipart_aborted_at: null
                  }
                }
          );

          // 未传 leaseMs 不抢占
          expect(
            await repo.markMultipartCompleting({
              tokenHash: orphanHash,
              completionAttemptId: 'retry-no-lease'
            })
          ).toBeNull();

          // 传入 leaseMs 成功抢占并由 $$NOW 写回合法 Date
          expect(
            await repo.markMultipartCompleting({
              tokenHash: orphanHash,
              completionAttemptId: `retry-${variant}`,
              leaseMs
            })
          ).toBe(`retry-${variant}`);
          const healed = await repo.findByTokenHash({ tokenHash: orphanHash });
          expect(healed?.multipart?.completingAt).toBeInstanceOf(Date);

          const failAbortedAt = new Date(now.getTime() + 5_000);
          expect(
            await repo.markMultipartCompleteFailed({
              tokenHash: orphanHash,
              completionAttemptId: `retry-${variant}`,
              abortedAt: failAbortedAt
            })
          ).toBe(true);
          expect(
            await repo.markMultipartCompleting({
              tokenHash: orphanHash,
              completionAttemptId: 'after-aborted',
              leaseMs: 1
            })
          ).toBeNull();
        }

        // 3. active -> aborted 与非 multipart 会话 CAS 防护
        const abortHash = makeTokenHash('abortactive');
        await repo.create({
          data: {
            tokenHash: abortHash,
            bucketName: 'fastgpt-private',
            objectKey: 'dataset/team-1/abort.bin',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'application/octet-stream' },
            expiresAt,
            multipart: {
              uploadId: 'upload-abort',
              partSize: 512,
              totalSize: 1024,
              status: 'active'
            }
          }
        });
        expect(await repo.markMultipartAborted({ tokenHash: abortHash, abortedAt: now })).toBe(
          true
        );
        expect(await repo.markMultipartAborted({ tokenHash: abortHash, abortedAt: now })).toBe(
          false
        );

        const singlePutHash = makeTokenHash('singleput');
        await repo.create({
          data: {
            tokenHash: singlePutHash,
            bucketName: 'fastgpt-private',
            objectKey: 'chat/single.txt',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'text/plain' },
            expiresAt
          }
        });
        expect(
          await repo.markMultipartCompleting({
            tokenHash: singlePutHash,
            completionAttemptId: 'attempt-single',
            leaseMs
          })
        ).toBeNull();
        expect(await repo.markMultipartAborted({ tokenHash: singlePutHash, abortedAt: now })).toBe(
          false
        );

        // 4. 写操作服务端时钟判活：已过期但尚未物理清理的 active / 租约超期 completing 会话均不可被占用或抢占复活。
        const currentServerNow = await getCurrentServerNow(ctx.dialect);
        const pastExpiresAt = new Date(currentServerNow.getTime() - 2_000);
        const expiredActiveHash = makeTokenHash('expactive');
        const expiredCompletingHash = makeTokenHash('expcompleting');

        await repo.create({
          data: {
            tokenHash: expiredActiveHash,
            bucketName: 'fastgpt-private',
            objectKey: 'dataset/team-1/expired-active.bin',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'application/octet-stream' },
            expiresAt: pastExpiresAt,
            multipart: {
              uploadId: 'upload-expired-active',
              partSize: 512,
              totalSize: 1024,
              status: 'active'
            }
          }
        });
        await repo.create({
          data: {
            tokenHash: expiredCompletingHash,
            bucketName: 'fastgpt-private',
            objectKey: 'dataset/team-1/expired-completing.bin',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'application/octet-stream' },
            expiresAt: pastExpiresAt,
            multipart: {
              uploadId: 'upload-expired-completing',
              partSize: 512,
              totalSize: 1024,
              status: 'completing',
              completionAttemptId: 'stale-expired-attempt',
              completingAt: new Date(currentServerNow.getTime() - (leaseMs + 5_000))
            }
          }
        });

        expect(
          await repo.markMultipartCompleting({
            tokenHash: expiredActiveHash,
            completionAttemptId: 'should-not-claim-expired-active'
          })
        ).toBeNull();
        expect(
          await repo.markMultipartCompleting({
            tokenHash: expiredActiveHash,
            completionAttemptId: 'should-not-claim-expired-active-lease',
            leaseMs
          })
        ).toBeNull();
        expect(
          await repo.markMultipartCompleting({
            tokenHash: expiredCompletingHash,
            completionAttemptId: 'should-not-takeover-expired-completing',
            leaseMs
          })
        ).toBeNull();

        if (ctx.dialect === 'mongo') {
          const rawCollection = getDbRuntime().bindMongoModel<
            S3UploadSessionMongoDoc,
            Model<S3UploadSessionMongoDoc>
          >(s3UploadSessionMongoCollection).collection;
          const activeDoc = await rawCollection.findOne({ tokenHash: expiredActiveHash });
          const completingDoc = await rawCollection.findOne({ tokenHash: expiredCompletingHash });
          expect(activeDoc?.multipart?.status).toBe('active');
          expect(activeDoc?.multipart?.completionAttemptId).toBeUndefined();
          expect(completingDoc?.multipart?.completionAttemptId).toBe('stale-expired-attempt');
        } else {
          const [activeRow, completingRow] = await Promise.all([
            getOceanBaseExecutor<S3UploadSessionDatabase>({ datasource: 'main' })
              .selectFrom(S3UploadSessionTableName)
              .select(['multipart_status', 'multipart_completion_attempt_id'])
              .where('token_hash', '=', expiredActiveHash)
              .executeTakeFirstOrThrow(),
            getOceanBaseExecutor<S3UploadSessionDatabase>({ datasource: 'main' })
              .selectFrom(S3UploadSessionTableName)
              .select(['multipart_status', 'multipart_completion_attempt_id'])
              .where('token_hash', '=', expiredCompletingHash)
              .executeTakeFirstOrThrow()
          ]);
          expect(activeRow.multipart_status).toBe('active');
          expect(activeRow.multipart_completion_attempt_id).toBeNull();
          expect(completingRow.multipart_completion_attempt_id).toBe('stale-expired-attempt');
        }
      });

      it('commits with ordered afterCommit hooks, executes runTransactionalReadPair inside active tx, and rolls back on failure', async () => {
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const hashA = makeTokenHash('txpaira');
        const hashB = makeTokenHash('txpairb');
        const events: string[] = [];

        const committed = await runInTransaction(async (tx) => {
          const docA = await repo.create({
            data: {
              tokenHash: hashA,
              bucketName: 'fastgpt-private',
              objectKey: 'tx/a.txt',
              maxSize: 1024,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt
            },
            tx
          });
          const docB = await repo.create({
            data: {
              tokenHash: hashB,
              bucketName: 'fastgpt-private',
              objectKey: 'tx/b.txt',
              maxSize: 1024,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt
            },
            tx
          });

          // 活跃事务内通过 runTransactionalReadPair 串行执行成对查询且强制走主库读己之写
          const [readA, readB] = await runTransactionalReadPair({
            tx,
            runFirst: () => repo.findByTokenHash({ tokenHash: hashA, tx, useReadReplica: true }),
            runSecond: () => repo.findByTokenHash({ tokenHash: hashB, tx, useReadReplica: true })
          });
          expect(readA?._id).toBe(docA._id);
          expect(readB?._id).toBe(docB._id);

          tx.afterCommit(() => {
            events.push(`first:${docA._id}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${docB._id}`);
          });

          return { docA, docB };
        });

        expect(events).toEqual([`first:${committed.docA._id}`, `second:${committed.docB._id}`]);
        expect(await repo.findByTokenHash({ tokenHash: hashA })).not.toBeNull();
        expect(await repo.findByTokenHash({ tokenHash: hashB })).not.toBeNull();

        // 事务异常回滚：不触发 afterCommit，不留下写入或状态修改
        const abortedHook = vi.fn();
        const rollbackHash = makeTokenHash('txrollback');
        const usedAt = new Date();
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                tokenHash: rollbackHash,
                bucketName: 'fastgpt-private',
                objectKey: 'tx/rollback.txt',
                maxSize: 1024,
                uploadPolicy: { defaultContentType: 'text/plain' },
                expiresAt
              },
              tx
            });
            await repo.markUsed({ tokenHash: hashA, usedAt, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx failure');
          })
        ).rejects.toThrow('simulated tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.findByTokenHash({ tokenHash: rollbackHash })).toBeNull();
        expect((await repo.findByTokenHash({ tokenHash: hashA }))?.usedAt).toBeUndefined();
      });

      it('deletes expired sessions in bounded batches via deleteExpiredBefore while preserving active sessions', async () => {
        const serverNow = await getCurrentServerNow(ctx.dialect);
        const cutoff = new Date(serverNow.getTime() + 10_000);

        await repo.create({
          data: {
            tokenHash: makeTokenHash('expclean1'),
            bucketName: 'fastgpt-private',
            objectKey: 'cleanup/1.txt',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'text/plain' },
            expiresAt: new Date(cutoff.getTime() - 2_000)
          }
        });
        await repo.create({
          data: {
            tokenHash: makeTokenHash('expclean2'),
            bucketName: 'fastgpt-private',
            objectKey: 'cleanup/2.txt',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'text/plain' },
            expiresAt: cutoff
          }
        });
        await repo.create({
          data: {
            tokenHash: makeTokenHash('actclean1'),
            bucketName: 'fastgpt-private',
            objectKey: 'cleanup/keep.txt',
            maxSize: 1024,
            uploadPolicy: { defaultContentType: 'text/plain' },
            expiresAt: new Date(cutoff.getTime() + 60 * 60 * 1000)
          }
        });

        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 1 })).toBe(1);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 10 })).toBe(1);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 10 })).toBe(0);
        expect(
          await repo.findByTokenHash({ tokenHash: makeTokenHash('actclean1') })
        ).not.toBeNull();
      });

      it('validates session dialect and datasource on the very first line before empty short-circuits', async () => {
        const wrongDialectTx = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: {}
        }).session;
        const wrongDatasourceTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: {}
        }).session;
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 60_000);

        for (const badTx of [wrongDialectTx, wrongDatasourceTx]) {
          await expect(repo.findByTokenHash({ tokenHash: '', tx: badTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.create({
              data: {
                tokenHash: makeTokenHash('badtx'),
                bucketName: 'fastgpt-private',
                objectKey: 'tx/bad.txt',
                maxSize: 1024,
                uploadPolicy: { defaultContentType: 'text/plain' },
                expiresAt
              },
              tx: badTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.markUsed({ tokenHash: makeTokenHash('badtx'), usedAt: now, tx: badTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.revoke({ tokenHash: makeTokenHash('badtx'), revokedAt: now, tx: badTx })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.markMultipartAborted({
              tokenHash: makeTokenHash('badtx'),
              abortedAt: now,
              tx: badTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(repo.deleteExpiredBefore({ limit: 0, tx: badTx })).rejects.toThrow(
            DbConfigurationError
          );
        }
      });

      it('forwards non-transactional ClientSession (inTransaction === false) and respects useReadReplica', async () => {
        if (ctx.dialect !== 'mongo') {
          return;
        }
        const boundModel = getDbRuntime().bindMongoModel<
          S3UploadSessionMongoDoc,
          Model<S3UploadSessionMongoDoc>
        >(s3UploadSessionMongoCollection);
        const rawSession = await boundModel.db.startSession();
        const createSpy = vi.spyOn(boundModel, 'create');
        const findOneSpy = vi.spyOn(boundModel, 'findOne');

        try {
          expect(rawSession.inTransaction()).toBe(false);
          const managed = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: rawSession
          });
          const tokenHash = makeTokenHash('nontxsession');
          const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

          const created = await repo.create({
            data: {
              tokenHash,
              bucketName: 'fastgpt-private',
              objectKey: 'nontx/session.txt',
              maxSize: 512,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt
            },
            tx: managed.session
          });
          const foundWithSession = await repo.findByTokenHash({
            tokenHash,
            tx: managed.session,
            useReadReplica: true
          });
          const foundOnReplica = await repo.findByTokenHash({
            tokenHash,
            useReadReplica: true
          });

          expect(foundWithSession?._id).toBe(created._id);
          expect(foundOnReplica?._id).toBe(created._id);
          expect(createSpy).toHaveBeenCalledTimes(1);
          expect(createSpy.mock.calls[0]?.[1]).toMatchObject({
            session: rawSession
          });
          expect(findOneSpy).toHaveBeenCalledTimes(2);
          const firstFindQuery =
            findOneSpy.mock.results[0]?.type === 'return'
              ? findOneSpy.mock.results[0].value
              : undefined;
          const secondFindQuery =
            findOneSpy.mock.results[1]?.type === 'return'
              ? findOneSpy.mock.results[1].value
              : undefined;
          expect(firstFindQuery?.getOptions()).toMatchObject({
            session: rawSession
          });
          expect(firstFindQuery?.getOptions()).not.toHaveProperty('readPreference');
          expect(secondFindQuery?.getOptions()).toMatchObject({
            readPreference: 'secondaryPreferred'
          });
        } finally {
          createSpy.mockRestore();
          findOneSpy.mockRestore();
          await rawSession.endSession();
        }
      });

      it('uses declared OceanBase indexes across primary query paths (EXPLAIN)', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor<S3UploadSessionDatabase>({ datasource: 'main' });
        const serverNow = await getCurrentServerNow('oceanbase');
        const baseExpMs = serverNow.getTime() + 60 * 60 * 1000;
        await obDb
          .insertInto(S3UploadSessionTableName)
          .values(
            Array.from({ length: 80 }, (_, index) => ({
              _id: createEntityId(),
              token_hash: makeTokenHash(`explain-us-${index}-`),
              bucket_name: index % 2 === 0 ? 'fastgpt-private' : 'fastgpt-public',
              object_key: `explain/us-${index}.bin`,
              max_size: 1024,
              upload_policy: JSON.stringify({ defaultContentType: 'application/octet-stream' }),
              file_hint: null,
              metadata: null,
              create_time: serverNow,
              expires_at: new Date(baseExpMs + index * 1000),
              used_at: null,
              revoked_at: null,
              multipart_upload_id: index === 0 ? 'mp-explain-0' : null,
              multipart_part_size: index === 0 ? 512 : null,
              multipart_total_size: index === 0 ? 1024 : null,
              multipart_status: index === 0 ? 'active' : null,
              multipart_completion_attempt_id: null,
              multipart_completing_at: null,
              multipart_completed_at: null,
              multipart_aborted_at: null
            }))
          )
          .execute();
        await sql`ANALYZE TABLE ${sql.table(S3UploadSessionTableName)}`.execute(obDb);

        const findPlans = await explainCapturedOceanBaseQueries({
          db: obDb,
          run: () => repo.findByTokenHash({ tokenHash: makeTokenHash('explain-us-0-') })
        });
        expect(findPlans).toHaveLength(1);
        expect(findPlans[0]?.plan).toContain('fg_s3_us_token_hash');
        expect(findPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

        const casPlans = await explainCapturedOceanBaseQueries({
          db: obDb,
          run: () =>
            repo.markMultipartCompleting({
              tokenHash: makeTokenHash('explain-us-0-'),
              completionAttemptId: 'attempt-ob-explain-1',
              leaseMs: 300_000
            })
        });
        expect(casPlans).toHaveLength(1);
        expect(casPlans[0]?.plan).toContain('fg_s3_us_token_hash');
        expect(casPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

        const deleteExpiredPlans = await explainCapturedOceanBaseQueries({
          db: obDb,
          run: () =>
            repo.deleteExpiredBefore({
              before: new Date(baseExpMs - 1000),
              limit: 10
            })
        });
        expect(deleteExpiredPlans).toHaveLength(1);
        expect(deleteExpiredPlans[0]?.plan).toContain('fg_s3_us_expires_at');
        expect(deleteExpiredPlans[0]?.plan).not.toContain('TABLE FULL SCAN');
      });
    });
  }
});

describe('S3UploadSessionRepository MongoDB legacy upgrade indexes & query plans', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy s3_upload_sessions indexes in place with zero drift and hits IXSCAN without COLLSCAN or SORT', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(S3UploadSessionCollectionName);

      // 1. 模拟旧版 schema.ts 预置存量 3 个索引与存量文档（含 __v: 0 与动态 metadata）
      await collection.createIndex({ tokenHash: 1 }, { unique: true });
      await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
      await collection.createIndex({ bucketName: 1, objectKey: 1 });

      const now = new Date();
      const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
      const legacyId = createEntityId();
      const legacyHash = makeTokenHash('legacyupgrade');
      await collection.insertOne({
        _id: new Types.ObjectId(legacyId),
        tokenHash: legacyHash,
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/legacy/doc.pdf',
        maxSize: 4096,
        uploadPolicy: { defaultContentType: 'application/pdf' },
        metadata: {
          originFilename: 'doc.pdf',
          legacyDynamicKey: 'preserved-value'
        },
        createTime: now,
        expiresAt,
        __v: 0
      });

      const beforeIndexes = await collection.indexes();

      // 2. 执行只增索引同步与全量核查：零错误、零漂移、零重建
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [s3UploadSessionMongoCollection]
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'bucketName_1_objectKey_1',
        'expiresAt_1',
        'tokenHash_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [s3UploadSessionMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const afterIndexes = await collection.indexes();
      expect(afterIndexes).toEqual(beforeIndexes);

      const tokenHashIdx = afterIndexes.find((idx) => idx.name === 'tokenHash_1');
      const expiresAtIdx = afterIndexes.find((idx) => idx.name === 'expiresAt_1');
      const objectIdx = afterIndexes.find((idx) => idx.name === 'bucketName_1_objectKey_1');
      expect(tokenHashIdx?.key).toEqual({ tokenHash: 1 });
      expect(tokenHashIdx?.unique).toBe(true);
      expect(expiresAtIdx?.key).toEqual({ expiresAt: 1 });
      expect(expiresAtIdx?.expireAfterSeconds).toBe(0);
      expect(objectIdx?.key).toEqual({ bucketName: 1, objectKey: 1 });

      // 验证新版仓储无损读取与更新旧库文档
      const repo = injectRepo(S3UploadSessionRepoToken);
      const loadedLegacy = await repo.findByTokenHash({ tokenHash: legacyHash });
      expect(loadedLegacy).toEqual({
        _id: legacyId,
        tokenHash: legacyHash,
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/legacy/doc.pdf',
        maxSize: 4096,
        uploadPolicy: { defaultContentType: 'application/pdf' },
        fileHint: undefined,
        metadata: {
          originFilename: 'doc.pdf',
          legacyDynamicKey: 'preserved-value'
        },
        createTime: now,
        expiresAt,
        usedAt: undefined,
        revokedAt: undefined,
        multipart: undefined
      });
      expect(await repo.markUsed({ tokenHash: legacyHash, usedAt: now })).toBe(true);

      // 3. 写入多批样本并验证核心查询 explain('executionStats') 命中目标索引且无 COLLSCAN / SORT
      await collection.insertMany(
        Array.from({ length: 40 }, (_, index) => ({
          _id: new Types.ObjectId(),
          tokenHash: makeTokenHash(`plan-${index}-`),
          bucketName: 'fastgpt-private',
          objectKey: `plan/obj-${index}.bin`,
          maxSize: 1024,
          uploadPolicy: { defaultContentType: 'application/octet-stream' },
          createTime: now,
          expiresAt
        }))
      );

      const model = harness.getModel(s3UploadSessionMongoCollection);
      const targetHash = makeTokenHash('plan-0-');
      const findOneSpy = vi.spyOn(model, 'findOne');
      let capturedQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findByTokenHash({ tokenHash: targetHash });
        const firstResult = findOneSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          capturedQuery = firstResult.value;
        }
      } finally {
        findOneSpy.mockRestore();
      }
      expect(capturedQuery).toBeDefined();
      if (capturedQuery === undefined) {
        throw new Error('Expected model.findOne to return a Query');
      }
      expect(capturedQuery.projection()).toEqual(S3_UPLOAD_SESSION_EXPLAIN_PROJECTION);

      const findByTokenPlan = inspectMongoExplainResult(
        await capturedQuery.clone().explain('executionStats')
      );
      expect(findByTokenPlan.hasCollscan).toBe(false);
      expect(findByTokenPlan.hasSort).toBe(false);
      expect(findByTokenPlan.usesIndex('tokenHash_1')).toBe(true);
      expect(findByTokenPlan.explain.executionStats.nReturned).toBe(1);
      expect(findByTokenPlan.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      const { explain: casPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          repo.markMultipartCompleting({
            tokenHash: targetHash,
            completionAttemptId: 'attempt-explain-1',
            leaseMs: 300_000
          })
      });
      expect(casPlan.hasCollscan).toBe(false);
      expect(casPlan.hasSort).toBe(false);
      expect(casPlan.usesIndex('tokenHash_1')).toBe(true);
      expect(casPlan.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 验证 deleteExpiredBefore 沿 expiresAt_1 索引有序清理且零 COLLSCAN / SORT
      const expiredCutoff = new Date(expiresAt.getTime() - 10_000);
      await collection.insertMany([
        {
          _id: new Types.ObjectId(),
          tokenHash: makeTokenHash('exp-1-'),
          bucketName: 'fastgpt-private',
          objectKey: 'plan/exp-1.bin',
          maxSize: 1024,
          uploadPolicy: { defaultContentType: 'application/octet-stream' },
          createTime: now,
          expiresAt: new Date(expiredCutoff.getTime() - 2_000)
        },
        {
          _id: new Types.ObjectId(),
          tokenHash: makeTokenHash('exp-2-'),
          bucketName: 'fastgpt-private',
          objectKey: 'plan/exp-2.bin',
          maxSize: 1024,
          uploadPolicy: { defaultContentType: 'application/octet-stream' },
          createTime: now,
          expiresAt: expiredCutoff
        }
      ]);
      const { explain: cleanupPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          expect(await repo.deleteExpiredBefore({ before: expiredCutoff, limit: 1 })).toBe(1);
        }
      });
      expect(cleanupPlan.hasCollscan).toBe(false);
      expect(cleanupPlan.hasSort).toBe(false);
      expect(cleanupPlan.usesIndex('expiresAt_1')).toBe(true);
      expect(await repo.deleteExpiredBefore({ before: expiredCutoff })).toBe(1);
      expect(await repo.deleteExpiredBefore({ before: expiredCutoff })).toBe(0);

      const objectIdxPlan = inspectMongoExplainResult(
        await collection
          .find(
            {
              bucketName: 'fastgpt-private',
              objectKey: 'plan/obj-0.bin'
            },
            { projection: { _id: 1 } }
          )
          .explain('executionStats')
      );
      expect(objectIdxPlan.hasCollscan).toBe(false);
      expect(objectIdxPlan.hasSort).toBe(false);
      expect(objectIdxPlan.usesIndex('bucketName_1_objectKey_1')).toBe(true);
      expect(objectIdxPlan.explain.executionStats.nReturned).toBe(1);

      expect(await collection.indexes()).toEqual(beforeIndexes);
    } finally {
      await harness.close();
    }
  });
});
