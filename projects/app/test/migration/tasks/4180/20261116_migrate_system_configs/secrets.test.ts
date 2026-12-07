import { toPlainRecord as asRecord } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { describe, expect, it, vi } from 'vitest';
import { getSystemInstanceConfigCollection } from '@test/utils/systemInstanceConfigFixture';
import { Types } from '@fastgpt/service/common/mongo';
import {
  decryptDomainSecrets,
  encryptDomainSecrets
} from '@fastgpt/service/common/system/systemInstanceConfig/secrets';
import {
  encryptStoredConfigSecrets,
  verifyStoredConfigSecrets
} from '@/migration/tasks/4180/20261116_migrate_system_configs/secrets';

// 密钥编解码由公共 setup 提前加载，使用同一真实 logger 检查迁移告警。
vi.unmock('@fastgpt/service/common/logger');
const getCollection = () => getSystemInstanceConfigCollection();
const assertActive = async () => {};

describe('encryptStoredConfigSecrets', () => {
  it('encrypts old secrets across domains, preserves existing ciphertext and is idempotent', async () => {
    const collection = getCollection();
    const alreadyEncrypted = encryptDomainSecrets({
      domain: 'auth',
      data: {
        loginProviders: { github: { secret: 'existing-secret' } }
      }
    });
    await collection.insertMany([
      {
        domain: 'auth',
        revision: 3,
        overrides: {
          loginProviders: {
            ...alreadyEncrypted.loginProviders,
            email: { pass: 'legacy-password' },
            google: { secret: '' }
          }
        },
        explicitDefaultPaths: ['loginProviders.microsoft.secret']
      },
      {
        domain: 'site',
        revision: 1,
        overrides: { name: 'Site', customDomain: { kc: { aliyun: 'legacy-key' } } }
      },
      {
        domain: 'providers',
        revision: 1,
        overrides: { documentParse: { customPdf: { key: 'legacy-pdf-key' } } }
      },
      { domain: 'proEnv', revision: 1, overrides: { unregistered: 'not-a-domain-secret' } }
    ]);

    await expect(verifyStoredConfigSecrets()).rejects.toThrow('secret migration incomplete');
    await encryptStoredConfigSecrets({ assertActive });
    await verifyStoredConfigSecrets();
    const after = await collection.find({}).sort({ domain: 1 }).toArray();
    const auth = after.find((item) => item.domain === 'auth')!;
    expect(auth.revision).toBe(4);
    expect(auth.explicitDefaultPaths).toEqual(['loginProviders.microsoft.secret']);
    expect(asRecord(asRecord(auth.overrides).loginProviders).github).toEqual(
      alreadyEncrypted.loginProviders.github
    );
    expect(asRecord(asRecord(asRecord(auth.overrides).loginProviders).email).pass).toEqual({
      secret: expect.any(String)
    });
    expect(asRecord(asRecord(asRecord(auth.overrides).loginProviders).google).secret).toBe('');
    expect(decryptDomainSecrets('auth', auth.overrides).loginProviders.email.pass).toBe(
      'legacy-password'
    );
    for (const domain of ['site', 'providers'] as const) {
      const doc = after.find((item) => item.domain === domain)!;
      expect(JSON.stringify(doc.overrides)).not.toContain('legacy-');
      expect(doc.revision).toBe(2);
    }
    expect(after.find((item) => item.domain === 'proEnv')?.revision).toBe(1);

    await encryptStoredConfigSecrets({ assertActive });
    expect(await collection.find({}).sort({ domain: 1 }).toArray()).toEqual(after);
  });

  it('retries a concurrent write and encrypts the latest administrator value', async () => {
    await getCollection().insertOne({
      domain: 'auth',
      revision: 1,
      overrides: { loginProviders: { github: { secret: 'old-value' } } }
    });
    const onWrite = vi.fn().mockImplementationOnce(async () => {
      await getCollection().updateOne(
        { domain: 'auth' },
        { $set: { 'overrides.loginProviders.github.secret': 'new-value' }, $inc: { revision: 1 } }
      );
    });

    await encryptStoredConfigSecrets({ assertActive: onWrite });
    const doc = await getCollection().findOne({ domain: 'auth' });
    expect(onWrite).toHaveBeenCalledTimes(2);
    expect(doc?.revision).toBe(3);
    expect(asRecord(asRecord(asRecord(doc?.overrides).loginProviders).github).secret).toEqual({
      secret: expect.any(String)
    });
    expect(decryptDomainSecrets('auth', doc?.overrides).loginProviders.github.secret).toBe(
      'new-value'
    );
  });

  it('refuses writes after lease loss but retains corrupt ciphertext with path-only warnings', async () => {
    await getCollection().insertOne({
      domain: 'auth',
      revision: 1,
      overrides: { loginProviders: { github: { secret: 'private-value' } } }
    });
    const before = await getCollection().findOne({ domain: 'auth' });
    await expect(
      encryptStoredConfigSecrets({
        assertActive: async () => {
          throw new Error('lease lost');
        }
      })
    ).rejects.toThrow('lease lost');
    expect(await getCollection().findOne({ domain: 'auth' })).toEqual(before);

    await getCollection().updateOne(
      { domain: 'auth' },
      { $set: { 'overrides.loginProviders.github.secret': { secret: 'private-value' } } }
    );
    const warn = vi.spyOn(getLogger(LogCategories.SYSTEM), 'warn').mockImplementation(() => {});
    await expect(verifyStoredConfigSecrets()).resolves.toBeUndefined();
    const invalid = await getCollection().findOne({ domain: 'auth' });
    await encryptStoredConfigSecrets({ assertActive: async () => {} });
    expect(await getCollection().findOne({ domain: 'auth' })).toEqual(invalid);
    expect(JSON.stringify(warn.mock.calls)).toContain('auth.loginProviders.github.secret');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-value');
    warn.mockRestore();
  });

  it('preserves historical BSON and date metadata outside registry secret paths', async () => {
    const metadata = {
      date: new Date('2026-01-01T00:00:00Z'),
      id: new Types.ObjectId()
    };
    await getCollection().insertOne({
      domain: 'commercial',
      revision: 1,
      overrides: {
        payment: { alipay: { appPrivateKey: 'legacy-private-key' } },
        subPlans: { legacyMetadata: metadata }
      }
    });
    const before = await getCollection().findOne({ domain: 'commercial' });

    await encryptStoredConfigSecrets({ assertActive });
    const after = await getCollection().findOne({ domain: 'commercial' });
    expect(asRecord(asRecord(after?.overrides).subPlans).legacyMetadata).toEqual(
      asRecord(asRecord(before?.overrides).subPlans).legacyMetadata
    );
    expect(asRecord(asRecord(asRecord(after?.overrides).payment).alipay).appPrivateKey).toEqual({
      secret: expect.any(String)
    });
    await verifyStoredConfigSecrets();
  });
});
