import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MAX_MULTIPART_PART_COUNT } from '@fastgpt/global/common/file/constants';
import { runTransactionalReadPair } from '@fastgpt/dal/db/base';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { isMongoUniqueConflictOnFields } from '@fastgpt/dal/db/mongo/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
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

describe('S3UploadSessionRepository Phase 1A dialect, hybrid mode & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    const repo = injectRepo(S3UploadSessionRepoToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60_000);

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          repo.create({
            data: {
              tokenHash: makeTokenHash('failclosed'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/a.txt',
              maxSize: 1024,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt
            }
          }),
        () => repo.findByTokenHash({ tokenHash: makeTokenHash('failclosed') }),
        () => repo.markUsed({ tokenHash: makeTokenHash('failclosed'), usedAt: now }),
        () =>
          repo.markMultipartCompleting({
            tokenHash: makeTokenHash('failclosed'),
            completionAttemptId: 'attempt-1'
          }),
        () =>
          repo.markMultipartCompleted({
            tokenHash: makeTokenHash('failclosed'),
            completionAttemptId: 'attempt-1',
            completedAt: now
          }),
        () =>
          repo.markMultipartCompleteFailed({
            tokenHash: makeTokenHash('failclosed'),
            completionAttemptId: 'attempt-1',
            abortedAt: now
          }),
        () => repo.markMultipartAborted({ tokenHash: makeTokenHash('failclosed'), abortedAt: now }),
        () => repo.revoke({ tokenHash: makeTokenHash('failclosed'), revokedAt: now })
      ],
      expectedMessagePattern: /S3UploadSessionRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [s3UploadSessionMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, supports repos-inferred tx, and rejects OceanBase or log DbSession', async () => {
    await runPhase1AHybridVerification({
      collections: [s3UploadSessionMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(S3UploadSessionRepoToken);
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
        const tokenHash = makeTokenHash('hybrid1');

        // 混合模式下通过 { repos: [S3UploadSessionRepoToken] } 自动推导 mongo 事务并提交。
        const created = await runInTransaction(
          async (mongoTx) =>
            repo.create({
              data: {
                tokenHash,
                bucketName: 'fastgpt-private',
                objectKey: 'chat/hybrid-1.txt',
                maxSize: 4096,
                uploadPolicy: { defaultContentType: 'text/plain' },
                metadata: { originFilename: 'hybrid-1.txt', customTag: 'v1' },
                expiresAt
              },
              tx: mongoTx
            }),
          { repos: [S3UploadSessionRepoToken] }
        );
        expect(getOceanBaseTxCalls()).toBe(0);
        expect(created.tokenHash).toBe(tokenHash);
        expect(await repo.findByTokenHash({ tokenHash })).toEqual(created);

        // 混合模式事务异常回滚验证
        const rollbackHash = makeTokenHash('hybridrollback');
        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.create({
                data: {
                  tokenHash: rollbackHash,
                  bucketName: 'fastgpt-private',
                  objectKey: 'chat/hybrid-rollback.txt',
                  maxSize: 4096,
                  uploadPolicy: { defaultContentType: 'text/plain' },
                  expiresAt
                },
                tx: mongoTx
              });
              throw new Error('simulated hybrid rollback');
            },
            { repos: [S3UploadSessionRepoToken] }
          )
        ).rejects.toThrow('simulated hybrid rollback');
        expect(await repo.findByTokenHash({ tokenHash: rollbackHash })).toBeNull();

        // 主 OceanBase DbSession 传入 Mongo-only 仓储必须在首行校验阶段 fail-closed 拒绝（含空 tokenHash 早退路径）。
        await assertRejectsOceanBaseTx((obTx) => repo.findByTokenHash({ tokenHash: '', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.create({
            data: {
              tokenHash: makeTokenHash('hybridbadtx'),
              bucketName: 'fastgpt-private',
              objectKey: 'chat/hybrid-bad.txt',
              maxSize: 1024,
              uploadPolicy: { defaultContentType: 'text/plain' },
              expiresAt
            },
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.markUsed({ tokenHash, usedAt: now, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.revoke({ tokenHash, revokedAt: now, tx: obTx })
        );

        // 独立 log 数据源 DbSession 传入 main 仓储同样在首行拒绝。
        await expect(
          runInTransaction(
            (logSession) => repo.findByTokenHash({ tokenHash: '', tx: logSession }),
            {
              dialect: 'mongo',
              datasource: 'log'
            }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) =>
              repo.markMultipartAborted({ tokenHash, abortedAt: now, tx: logSession }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
      }
    });
  });
});

describe('S3UploadSessionRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [s3UploadSessionMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(S3UploadSessionRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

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
        expect(await repo.findByTokenHash({ tokenHash: '' })).toBeNull();
        expect(await repo.findByTokenHash({ tokenHash: makeTokenHash('missing') })).toBeNull();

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

        // 历史原始行携带 null 可选字段及嵌套 null 时安全归一化为 undefined，且保留 __v 兼容
        const legacyId = createEntityId();
        const legacyHash = makeTokenHash('legacy1');
        const legacyCreateTime = new Date('2026-12-01T07:00:00.000Z');
        await ctx.insertRawRow({
          table: S3UploadSessionCollectionName,
          row: {
            _id: new Types.ObjectId(legacyId),
            tokenHash: legacyHash,
            bucketName: 'fastgpt-private',
            objectKey: 'chat/legacy.txt',
            maxSize: 2048,
            uploadPolicy: {
              defaultContentType: 'text/plain',
              allowedExtensions: null,
              extensionRules: [{ extension: '.txt', source: null, verification: null }],
              allowedMimeTypes: null,
              fallbackExtension: null,
              allowMissingExtension: null,
              allowAnyFileType: null,
              textFallbackExtension: null
            },
            fileHint: {
              filename: 'legacy.txt',
              contentType: null,
              declaredExtension: null,
              declaredFilename: null,
              source: null,
              size: null
            },
            metadata: null,
            createTime: legacyCreateTime,
            expiresAt,
            usedAt: null,
            revokedAt: null,
            multipart: null,
            __v: 0
          }
        });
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

        const corruptedFixtures: Array<{ tokenHash: string; row: Record<string, unknown> }> = [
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

        for (const fixture of corruptedFixtures) {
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

        // 跨版本未知规则来源与文件提示来源在读路径安全归约为 undefined，未知安全校验模式仍 fail-closed 抛错。
        const futureSourceToken = makeTokenHash('futuresource');
        await ctx.insertRawRow({
          table: S3UploadSessionCollectionName,
          row: {
            _id: new Types.ObjectId(),
            tokenHash: futureSourceToken,
            bucketName: 'fastgpt-private',
            objectKey: 'chat/future-source.txt',
            maxSize: 1024,
            uploadPolicy: {
              defaultContentType: 'text/plain',
              extensionRules: [{ extension: '.txt', source: 'future-plugin', verification: 'text' }]
            },
            fileHint: {
              filename: 'future-source.txt',
              source: 'future-origin'
            },
            createTime: now,
            expiresAt
          }
        });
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
        await ctx.insertRawRow({
          table: S3UploadSessionCollectionName,
          row: {
            _id: new Types.ObjectId(),
            tokenHash: badVerificationToken,
            bucketName: 'fastgpt-private',
            objectKey: 'chat/bad-verify.txt',
            maxSize: 1024,
            uploadPolicy: {
              defaultContentType: 'text/plain',
              extensionRules: [{ extension: '.txt', verification: 'future-scan' }]
            },
            createTime: now,
            expiresAt
          }
        });
        await expect(
          repo.findByTokenHash({ tokenHash: badVerificationToken })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 已过期会话（expiresAt <= $$NOW）即使尚未被后台 TTL 清扫也必须立即拦截返回 null，且未过期会话正常返回
        const serverNow = await getCurrentMongoServerTime(s3UploadSessionMongoCollection);
        const expiredHash = makeTokenHash('inlinettlexpired');
        const activeHash = makeTokenHash('inlinettlactive');
        await ctx.insertRawRow({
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
        });
        await ctx.insertRawRow({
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
        });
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
        expect(isMongoUniqueConflictOnFields({ error: tokenConflict, fields: ['tokenHash'] })).toBe(
          true
        );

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
        expect(isMongoUniqueConflictOnFields({ error: idConflict, fields: ['_id'] })).toBe(true);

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

      it('enforces atomic multipart CAS transitions using MongoDB $$NOW lease clock, fences stale attempts, and heals missing/null/corrupted completingAt', async () => {
        const leaseMs = 5 * 60 * 1000;
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const rawCollection = getDbRuntime().bindMongoModel<
          S3UploadSessionMongoDoc,
          Model<S3UploadSessionMongoDoc>
        >(s3UploadSessionMongoCollection).collection;

        // 1. 并发抢占 active -> completing：仅 1 个 contender 胜出，completingAt 由 MongoDB $$NOW 写入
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

        const beforeAcquireServerTime = await getCurrentMongoServerTime(
          s3UploadSessionMongoCollection
        );
        const raceResults = await Promise.all(
          Array.from({ length: 5 }, (_, index) =>
            repo.markMultipartCompleting({
              tokenHash: raceHash,
              completionAttemptId: `attempt-race-${index}`
            })
          )
        );
        const afterAcquireServerTime = await getCurrentMongoServerTime(
          s3UploadSessionMongoCollection
        );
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
        const serverNowNearExpiry = await getCurrentMongoServerTime(s3UploadSessionMongoCollection);
        await rawCollection.updateOne(
          { tokenHash: raceHash },
          {
            $set: {
              'multipart.completingAt': new Date(serverNowNearExpiry.getTime() - (leaseMs - 5_000))
            }
          }
        );
        expect(
          await repo.markMultipartCompleting({
            tokenHash: raceHash,
            completionAttemptId: 'attempt-before-expiry',
            leaseMs
          })
        ).toBeNull();

        // 租约到期（completingAt <= $$NOW - leaseMs）可原子抢占，使用 $literal 保护 `$` 前缀 token，旧 attempt 立即失效
        await rawCollection.updateOne(
          { tokenHash: raceHash },
          {
            $set: {
              'multipart.completingAt': new Date(serverNowNearExpiry.getTime() - (leaseMs + 2_000))
            }
          }
        );
        const beforeReclaimServerTime = await getCurrentMongoServerTime(
          s3UploadSessionMongoCollection
        );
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

        // 2. 缺失、null 或非 Date 的异常 completingAt 在传入 leaseMs 时必须可抢占并由 $$NOW 原地自愈
        for (const variant of ['missing', 'null', 'string'] as const) {
          const orphanHash = makeTokenHash(`orphan${variant}`);
          await ctx.insertRawRow({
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
          });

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

      it('forwards non-transactional ClientSession (inTransaction === false) and respects useReadReplica', async () => {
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
