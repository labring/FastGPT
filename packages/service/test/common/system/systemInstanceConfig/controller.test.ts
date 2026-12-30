import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  clearSystemInstanceConfigCollection,
  createSystemInstanceConfigContainerMock,
  findOneSystemInstanceConfigDoc,
  countSystemInstanceConfigDocs,
  getSystemInstanceConfigCollection,
  seedSystemInstanceConfigDocs
} from '@test/utils/systemInstanceConfigFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return createSystemInstanceConfigContainerMock(actual);
});

import {
  getDomainConfig,
  getDomainConfigForAdmin,
  updateDomainConfig,
  batchUpdateDomainConfigs,
  getSystemInstanceConfigSnapshot,
  reloadSystemInstanceConfig
} from '../../../../common/system/systemInstanceConfig/controller';
import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
import { systemInstanceConfig } from '../../../../common/system/systemInstanceConfig/service';
import { validateFileUrlDomain } from '../../../../common/security/fileUrlValidator';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { connectionMongo } from '../../../../common/mongo';
import {
  getDomainDefaultConfig,
  type SystemInstanceConfigDomainMap
} from '@fastgpt/global/common/system/config/schema';
import type { DeepPartial } from '@fastgpt/global/common/system/config/type';
import { GetSystemInitDataResponseSchema } from '@fastgpt/global/openapi/common/system/api';
import { encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';

describe('systemInstanceConfig controller', () => {
  beforeEach(async () => {
    await clearSystemInstanceConfigCollection();
  });

  it('accepts an unset runtime URL but rejects empty and malformed administrative URL updates', async () => {
    expect((await getDomainConfig('site')).effectiveConfig.publicUrl).toBe('');
    for (const publicUrl of [
      '',
      '   ',
      'invalid',
      'https://u:p@site.test',
      'https://site.test?key=value'
    ]) {
      await expect(
        updateDomainConfig({
          domain: 'site',
          expectedRevision: 0,
          submittedOverrides: { publicUrl },
          actor: { actor: 'admin' }
        })
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);
    }
    expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toBeNull();
    const result = await updateDomainConfig({
      domain: 'site',
      expectedRevision: 0,
      submittedOverrides: { publicUrl: ' https://main.test/ ' },
      actor: { actor: 'admin' }
    });
    expect(result.effectiveConfig.publicUrl).toBe('https://main.test');
  });

  it.each(['missing', 'empty'])(
    'rejects new external provider variables for a %s configuration before writing any scopes',
    async (state) => {
      if (state === 'empty') {
        await seedSystemInstanceConfigDocs({
          domain: 'providers',
          revision: 1,
          overrides: { externalProviderWorkflowVariables: [] }
        });
      }
      await expect(
        batchUpdateDomainConfigs({
          items: [
            { domain: 'site', expectedRevision: 0, overrides: { name: 'Must not be saved' } },
            {
              domain: 'providers',
              expectedRevision: state === 'empty' ? 1 : 0,
              overrides: {
                externalProviderWorkflowVariables: [{ name: 'New', key: 'System_new' }]
              }
            }
          ],
          actor: { actor: 'admin' }
        })
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toBeNull();
      expect(
        (await getDomainConfig('providers')).effectiveConfig.externalProviderWorkflowVariables
      ).toEqual([]);
    }
  );

  it('preserves and edits existing external variables but prevents reactivation after clearing', async () => {
    const entries = [{ name: 'Legacy', key: 'System_legacy', intro: '', isOpen: true, url: '' }];
    await seedSystemInstanceConfigDocs({
      domain: 'providers',
      revision: 1,
      overrides: { externalProviderWorkflowVariables: entries }
    });
    const unrelated = await updateDomainConfig({
      domain: 'providers',
      expectedRevision: 1,
      submittedOverrides: { documentParse: { customPdf: { price: 2.5 } } },
      actor: { actor: 'admin' }
    });
    expect(unrelated.effectiveConfig.externalProviderWorkflowVariables).toEqual(entries);

    const edited = await updateDomainConfig({
      domain: 'providers',
      expectedRevision: unrelated.revision,
      submittedOverrides: {
        externalProviderWorkflowVariables: [{ ...entries[0], name: 'Edited' }]
      },
      actor: { actor: 'admin' }
    });
    expect(edited.effectiveConfig.externalProviderWorkflowVariables[0].name).toBe('Edited');

    const cleared = await updateDomainConfig({
      domain: 'providers',
      expectedRevision: edited.revision,
      submittedOverrides: { externalProviderWorkflowVariables: [] },
      actor: { actor: 'admin' }
    });
    expect(cleared.effectiveConfig.externalProviderWorkflowVariables).toEqual([]);
    expect(cleared.effectiveConfig.documentParse.customPdf.price).toBe(2.5);
    await expect(
      updateDomainConfig({
        domain: 'providers',
        expectedRevision: cleared.revision,
        submittedOverrides: { externalProviderWorkflowVariables: entries },
        actor: { actor: 'admin' }
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(
      (await getDomainConfig('providers')).effectiveConfig.externalProviderWorkflowVariables
    ).toEqual([]);
  });

  it('stores the origins switch independently while retaining the legacy allowlist', async () => {
    const origins = ['https://legacy.example.com'];
    await seedSystemInstanceConfigDocs({
      domain: 'security',
      revision: 1,
      overrides: { allowedOrigins: origins }
    });
    const disabled = await updateDomainConfig({
      domain: 'security',
      expectedRevision: 1,
      submittedOverrides: { allowedOriginsEnabled: false },
      actor: { actor: 'admin' }
    });
    const stored = await findOneSystemInstanceConfigDoc({ domain: 'security' });
    expect(stored?.overrides).toMatchObject({
      allowedOriginsEnabled: false,
      allowedOrigins: origins
    });
    expect((await getSystemInstanceConfigSnapshot()).snapshot.security).toMatchObject({
      allowedOriginsEnabled: false,
      allowedOrigins: origins
    });
    const enabled = await updateDomainConfig({
      domain: 'security',
      expectedRevision: disabled.revision,
      submittedOverrides: { allowedOriginsEnabled: true },
      actor: { actor: 'admin' }
    });
    expect(enabled.effectiveConfig).toMatchObject({
      allowedOriginsEnabled: true,
      allowedOrigins: origins
    });
  });

  it.each([false, true])(
    'prevents creating deprecated fast-login entries with an existing empty scope: %s',
    async (existing) => {
      if (existing) {
        await seedSystemInstanceConfigDocs({
          domain: 'auth',
          revision: 1,
          overrides: { fastLogin: [] }
        });
      }
      await expect(
        updateDomainConfig({
          domain: 'auth',
          expectedRevision: existing ? 1 : 0,
          submittedOverrides: { fastLogin: [{ key: 'new', authUrl: 'https://login.test' }] },
          actor: { actor: 'admin' }
        })
      ).rejects.toMatchObject({ statusCode: 400 });
      expect((await getDomainConfig('auth')).effectiveConfig.fastLogin).toEqual([]);
    }
  );

  it('keeps legacy fast login editable and preserves its clear intent without allowing reactivation', async () => {
    const legacy = [{ key: 'legacy', authUrl: 'https://legacy-login.test' }];
    await seedSystemInstanceConfigDocs({
      domain: 'auth',
      revision: 1,
      overrides: { fastLogin: legacy }
    });
    const edited = await updateDomainConfig({
      domain: 'auth',
      expectedRevision: 1,
      submittedOverrides: { fastLogin: [{ key: 'legacy', authUrl: 'https://updated-login.test' }] },
      actor: { actor: 'admin' }
    });
    expect(edited.effectiveConfig.fastLogin[0].authUrl).toBe('https://updated-login.test');
    const cleared = await updateDomainConfig({
      domain: 'auth',
      expectedRevision: edited.revision,
      submittedOverrides: { fastLogin: [] },
      actor: { actor: 'admin' }
    });
    expect(cleared.effectiveConfig.fastLogin).toEqual([]);
    const stored = await findOneSystemInstanceConfigDoc({ domain: 'auth' });
    expect(stored?.explicitDefaultPaths).toContain('fastLogin');
    await expect(
      updateDomainConfig({
        domain: 'auth',
        expectedRevision: cleared.revision,
        submittedOverrides: { fastLogin: legacy },
        actor: { actor: 'admin' }
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    const unrelated = await updateDomainConfig({
      domain: 'auth',
      expectedRevision: cleared.revision,
      submittedOverrides: { openApiKeyMaxCount: 42 },
      actor: { actor: 'admin' }
    });
    expect(unrelated.effectiveConfig.fastLogin).toEqual([]);
  });

  it.each([undefined, false])(
    'prevents enabling deprecated OpenAI accounts from %s',
    async (value) => {
      if (value === false) {
        await seedSystemInstanceConfigDocs({
          domain: 'feature',
          revision: 1,
          overrides: { showOpenaiAccount: false }
        });
      }
      await expect(
        batchUpdateDomainConfigs({
          items: [
            { domain: 'site', expectedRevision: 0, overrides: { name: 'Should not be saved' } },
            {
              domain: 'feature',
              expectedRevision: value === false ? 1 : 0,
              overrides: { showOpenaiAccount: true }
            }
          ],
          actor: { actor: 'admin' }
        })
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toBeNull();
      expect((await getDomainConfig('feature')).effectiveConfig.showOpenaiAccount).toBe(false);
    }
  );

  it('preserves an enabled legacy OpenAI account switch but never re-enables it after saving false', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'feature',
      revision: 1,
      overrides: { showOpenaiAccount: true }
    });
    const kept = await updateDomainConfig({
      domain: 'feature',
      expectedRevision: 1,
      submittedOverrides: { showOpenaiAccount: true, enableTeamModel: true },
      actor: { actor: 'admin' }
    });
    expect(kept.effectiveConfig.showOpenaiAccount).toBe(true);
    const closed = await updateDomainConfig({
      domain: 'feature',
      expectedRevision: kept.revision,
      submittedOverrides: { showOpenaiAccount: false },
      actor: { actor: 'admin' }
    });
    expect(closed.effectiveConfig.showOpenaiAccount).toBe(false);
    const stored = await findOneSystemInstanceConfigDoc({ domain: 'feature' });
    expect(stored?.explicitDefaultPaths).toContain('showOpenaiAccount');
    await expect(
      updateDomainConfig({
        domain: 'feature',
        expectedRevision: closed.revision,
        submittedOverrides: { showOpenaiAccount: true },
        actor: { actor: 'admin' }
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    const unrelated = await updateDomainConfig({
      domain: 'feature',
      expectedRevision: closed.revision,
      submittedOverrides: { enableTeamModel: false },
      actor: { actor: 'admin' }
    });
    expect(unrelated.effectiveConfig.showOpenaiAccount).toBe(false);
  });

  it('changes the runtime version when a scope is recreated with the same revision', async () => {
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 1,
      overrides: { name: 'Before' }
    });
    const before = await getSystemInstanceConfigSnapshot();
    await clearSystemInstanceConfigCollection();
    await seedSystemInstanceConfigDocs({
      domain: 'site',
      revision: 1,
      overrides: { name: 'After' }
    });
    const after = await getSystemInstanceConfigSnapshot();
    expect(after.snapshot.site.name).toBe('After');
    expect(after.versionTag).not.toBe(before.versionTag);
  });

  describe('getDomainConfig', () => {
    it('returns default config and revision 0 when no record in DB', async () => {
      const res = await getDomainConfig('site');

      expect(res.domain).toBe('site');
      expect(res.revision).toBe(0);
      expect(res.overrides).toEqual({});
      expect(res.effectiveConfig).toEqual(getDomainDefaultConfig('site'));
    });

    it('reads legacy plaintext and decrypts persisted ciphertext', async () => {
      await seedSystemInstanceConfigDocs({
        domain: 'providers',
        revision: 1,
        overrides: {
          documentParse: {
            customPdf: {
              url: 'https://pdf.example.com',
              key: 'legacy-plaintext',
              doc2xKey: { secret: encryptSecret('encrypted-key') }
            }
          }
        },
        updatedBy: { actor: 'admin' }
      });

      const result = await getDomainConfig('providers');
      expect(result.effectiveConfig.documentParse.customPdf).toMatchObject({
        key: 'legacy-plaintext',
        doc2xKey: 'encrypted-key'
      });
      expect(result.overrides.documentParse?.customPdf?.doc2xKey).toBe('encrypted-key');
    });
  });

  describe('updateDomainConfig', () => {
    const validOpenSandbox = {
      baseUrl: 'https://sandbox.test',
      apiKey: 'sandbox-key',
      image: 'fastgpt/sandbox:latest',
      volumeManagerUrl: 'http://volume-manager.test',
      volumeManagerToken: 'vm-token'
    };
    const validProxy = {
      wsUrl: 'wss://proxy.test',
      previewUrl: 'https://proxy.test',
      secret: 'proxy_secret_32_characters_minimum'
    };
    const saveSubservice = (
      expectedRevision: number,
      submittedOverrides: DeepPartial<SystemInstanceConfigDomainMap['subservice']>
    ) =>
      updateDomainConfig({
        domain: 'subservice',
        expectedRevision,
        submittedOverrides,
        actor: { actor: 'admin' }
      });
    const expectParseErrorAtPath = async (promise: Promise<unknown>, path: string[]) => {
      const error = await promise.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiRequestInputParseError);
      if (error instanceof ApiRequestInputParseError) {
        expect(error.cause.issues).toContainEqual(expect.objectContaining({ path }));
      }
    };

    it.each(['wsUrl', 'secret'] as const)(
      'rejects an enabled sandbox with missing %s before writing and allows empty previewUrl',
      async (missing) => {
        await expectParseErrorAtPath(
          saveSubservice(0, {
            agentSandbox: {
              enabled: true,
              opensandbox: validOpenSandbox,
              proxy: { ...validProxy, [missing]: '' }
            }
          }),
          ['subservice', 'agentSandbox', 'proxy', missing]
        );
        expect(await findOneSystemInstanceConfigDoc({ domain: 'subservice' })).toBeNull();

        const saved = await saveSubservice(0, {
          agentSandbox: {
            enabled: true,
            opensandbox: validOpenSandbox,
            proxy: { ...validProxy, previewUrl: '' }
          }
        });
        expect(saved.effectiveConfig.agentSandbox.proxy.previewUrl).toBe('');
      }
    );

    it.each([
      {
        field: 'wsUrl' as const,
        legacyUrl: 'wss://legacy.test/ws?legacy=1',
        nextUrl: 'wss://clean.test/sandbox',
        badUrl: 'wss://new.test?bad=1'
      },
      {
        field: 'previewUrl' as const,
        legacyUrl: 'https://legacy.test/p?legacy=1',
        nextUrl: '',
        badUrl: 'https://new.test/p?bad=1'
      }
    ])(
      'preserves untouched legacy $field with query across saves while rejecting new query or unknown keys',
      async ({ field, legacyUrl, nextUrl, badUrl }) => {
        await seedSystemInstanceConfigDocs({
          domain: 'subservice',
          revision: 1,
          overrides: {
            agentSandbox: {
              enabled: true,
              opensandbox: validOpenSandbox,
              proxy: { ...validProxy, [field]: legacyUrl, legacyRetiredKey: 'old' }
            }
          }
        });
        const r2 = await saveSubservice(1, {
          mcp: { enabled: false },
          agentSandbox: { common: { cpuCount: 2 } }
        });
        expect(r2.effectiveConfig.agentSandbox.proxy[field]).toBe(legacyUrl);
        const r3 = await saveSubservice(r2.revision, { agentSandbox: { enabled: false } });
        expect(r3.effectiveConfig.agentSandbox.proxy[field]).toBe(legacyUrl);
        const r4 = await saveSubservice(r3.revision, {
          agentSandbox: { proxy: { [field]: `  ${legacyUrl}  ` } }
        });
        expect(
          (await getDomainConfig('subservice')).effectiveConfig.agentSandbox.proxy[field]
        ).toBe(legacyUrl);
        await expectParseErrorAtPath(
          saveSubservice(r4.revision, { agentSandbox: { proxy: { [field]: badUrl } } }),
          ['subservice', 'agentSandbox', 'proxy', field]
        );
        await expect(
          batchUpdateDomainConfigs({
            items: [
              {
                domain: 'subservice',
                expectedRevision: r4.revision,
                overrides: { agentSandbox: { proxy: { unknownKey: true } } }
              }
            ],
            actor: { actor: 'admin' }
          })
        ).rejects.toBeInstanceOf(ApiRequestInputParseError);
        expect(await getDomainConfig('subservice')).toMatchObject({
          revision: r4.revision,
          effectiveConfig: { agentSandbox: { proxy: { [field]: legacyUrl } } }
        });
        const r5 = await saveSubservice(r4.revision, {
          agentSandbox: { proxy: { [field]: nextUrl } }
        });
        expect(r5.effectiveConfig.agentSandbox.proxy[field]).toBe(nextUrl);
        await expectParseErrorAtPath(
          saveSubservice(r5.revision, { agentSandbox: { proxy: { [field]: badUrl } } }),
          ['subservice', 'agentSandbox', 'proxy', field]
        );
        expect((await getDomainConfig('subservice')).revision).toBe(r5.revision);
      }
    );

    it('validates the decrypted proxy secret when a partial update omits it', async () => {
      await saveSubservice(0, {
        agentSandbox: { enabled: true, opensandbox: validOpenSandbox, proxy: validProxy }
      });
      await saveSubservice(1, { agentSandbox: { proxy: { wsUrl: 'wss://updated.test' } } });
      expect((await getDomainConfig('subservice')).effectiveConfig.agentSandbox.proxy).toEqual({
        wsUrl: 'wss://updated.test',
        previewUrl: 'https://proxy.test',
        secret: validProxy.secret
      });
      await expect(
        updateDomainConfig({
          domain: 'subservice',
          expectedRevision: 2,
          submittedOverrides: { agentSandbox: { proxy: { secret: 'short' } } },
          actor: { actor: 'admin' }
        })
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);
      expect((await getDomainConfig('subservice')).revision).toBe(2);
    });

    it('creates first document with revision 1 when expectedRevision is 0', async () => {
      const updated = await updateDomainConfig({
        domain: 'site',
        expectedRevision: 0,
        submittedOverrides: {
          name: 'FastGPT Enterprise'
        },
        actor: {
          actor: 'admin',
          username: 'root'
        }
      });

      expect(updated.domain).toBe('site');
      expect(updated.revision).toBe(1);
      expect(updated.overrides.name).toBe('FastGPT Enterprise');
      expect(updated.effectiveConfig.name).toBe('FastGPT Enterprise');
      expect(updated.effectiveConfig.docUrl).toBe('https://doc.fastgpt.io'); // defaults preserved
    });

    it('increments revision on consecutive updates', async () => {
      await updateDomainConfig({
        domain: 'site',
        expectedRevision: 0,
        submittedOverrides: { name: 'V1' },
        actor: { actor: 'admin' }
      });

      const updatedV2 = await updateDomainConfig({
        domain: 'site',
        expectedRevision: 1,
        submittedOverrides: { name: 'V2' },
        actor: { actor: 'admin' }
      });

      expect(updatedV2.revision).toBe(2);
      expect(updatedV2.effectiveConfig.name).toBe('V2');
    });

    it('throws 409 conflict when expectedRevision does not match', async () => {
      await updateDomainConfig({
        domain: 'site',
        expectedRevision: 0,
        submittedOverrides: { name: 'V1' },
        actor: { actor: 'admin' }
      });

      // Try updating with stale expectedRevision 0
      await expect(
        updateDomainConfig({
          domain: 'site',
          expectedRevision: 0,
          submittedOverrides: { name: 'Stale' },
          actor: { actor: 'admin' }
        })
      ).rejects.toThrowError(/Revision conflict/);
    });

    it('treats a mask-shaped string as a replacement secret', async () => {
      await updateDomainConfig({
        domain: 'providers',
        expectedRevision: 0,
        submittedOverrides: {
          documentParse: {
            customPdf: {
              url: 'https://pdf.example.com',
              key: 'original-secret-key'
            }
          }
        },
        actor: { actor: 'admin' }
      });

      const updated = await updateDomainConfig({
        domain: 'providers',
        expectedRevision: 1,
        submittedOverrides: {
          documentParse: {
            customPdf: {
              url: 'https://pdf.new-domain.com',
              key: '******'
            }
          }
        },
        actor: { actor: 'admin' }
      });

      expect(updated.effectiveConfig.documentParse.customPdf.url).toBe(
        'https://pdf.new-domain.com'
      );
      expect(updated.effectiveConfig.documentParse.customPdf.key).toBe('******');
      expect((await getDomainConfig('providers')).effectiveConfig.documentParse.customPdf.key).toBe(
        '******'
      );
    });

    describe('partial override merge', () => {
      it('preserves omitted fields when saving a partial override', async () => {
        await updateDomainConfig({
          domain: 'site',
          expectedRevision: 0,
          submittedOverrides: {
            name: 'V1',
            docUrl: 'https://custom-doc.example.com',
            scripts: [{ src: 'a.js' }]
          },
          actor: { actor: 'admin' }
        });

        const updated = await updateDomainConfig({
          domain: 'site',
          expectedRevision: 1,
          submittedOverrides: { name: 'V2' },
          actor: { actor: 'admin' }
        });

        expect(updated.overrides).toMatchObject({
          name: 'V2',
          docUrl: 'https://custom-doc.example.com',
          scripts: [{ src: 'a.js' }]
        });
        expect(updated.effectiveConfig.docUrl).toBe('https://custom-doc.example.com');
        expect(updated.effectiveConfig.scripts).toEqual([{ src: 'a.js' }]);
      });

      it('merges nested objects and preserves an omitted secret', async () => {
        const storedKey = (overrides: unknown) =>
          (overrides as { documentParse?: { customPdf?: { key?: unknown } } } | undefined)
            ?.documentParse?.customPdf?.key;
        await updateDomainConfig({
          domain: 'providers',
          expectedRevision: 0,
          submittedOverrides: {
            documentParse: {
              customPdf: {
                url: 'https://pdf.example.com',
                key: 'original-secret-key'
              }
            }
          },
          actor: { actor: 'admin' }
        });

        const firstDoc = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
        const firstStoredOverrides = firstDoc?.overrides;
        expect(storedKey(firstStoredOverrides)).toEqual({ secret: expect.any(String) });
        expect(JSON.stringify(firstDoc?.overrides)).not.toContain('original-secret-key');

        const updated = await updateDomainConfig({
          domain: 'providers',
          expectedRevision: 1,
          submittedOverrides: {
            documentParse: {
              customPdf: {
                timeoutSeconds: 900
              }
            }
          },
          actor: { actor: 'admin' }
        });

        expect(updated.overrides.documentParse?.customPdf?.url).toBe('https://pdf.example.com');
        expect(updated.overrides.documentParse?.customPdf?.timeoutSeconds).toBe(900);
        expect(updated.overrides.documentParse?.customPdf?.key).toBe('original-secret-key');
        expect(updated.effectiveConfig.documentParse.customPdf.key).toBe('original-secret-key');
        const preserved = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
        expect(storedKey(preserved?.overrides)).toEqual(storedKey(firstStoredOverrides));

        const snapshot = await getSystemInstanceConfigSnapshot();
        expect(snapshot.snapshot.providers.documentParse.customPdf.key).toBe('original-secret-key');

        await updateDomainConfig({
          domain: 'providers',
          expectedRevision: 2,
          submittedOverrides: { documentParse: { customPdf: { key: 'replacement-key' } } },
          actor: { actor: 'admin' }
        });
        const replacementDoc = await findOneSystemInstanceConfigDoc({
          domain: 'providers'
        });
        expect(storedKey(replacementDoc?.overrides)).toEqual({ secret: expect.any(String) });
        expect(storedKey(replacementDoc?.overrides)).not.toEqual(storedKey(firstStoredOverrides));
        expect(
          (await getDomainConfig('providers')).effectiveConfig.documentParse.customPdf.key
        ).toBe('replacement-key');

        await updateDomainConfig({
          domain: 'providers',
          expectedRevision: 3,
          submittedOverrides: { documentParse: { customPdf: { key: '' } } },
          actor: { actor: 'admin' }
        });
        const clearedDoc = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
        expect(clearedDoc?.overrides).not.toHaveProperty('documentParse.customPdf.key');
        expect(clearedDoc?.explicitDefaultPaths).toContain('documentParse.customPdf.key');
        expect(
          (await getDomainConfig('providers')).effectiveConfig.documentParse.customPdf.key
        ).toBe('');
      });

      it('treats an empty string as an explicit override', async () => {
        await updateDomainConfig({
          domain: 'site',
          expectedRevision: 0,
          submittedOverrides: { docUrl: 'https://custom-doc.example.com' },
          actor: { actor: 'admin' }
        });

        const updated = await updateDomainConfig({
          domain: 'site',
          expectedRevision: 1,
          submittedOverrides: { docUrl: '' },
          actor: { actor: 'admin' }
        });

        expect(updated.overrides.docUrl).toBe('');
        expect(updated.effectiveConfig.docUrl).toBe('');
      });

      it('clears an array explicitly and keeps other fields and explicit-default intent', async () => {
        await updateDomainConfig({
          domain: 'site',
          expectedRevision: 0,
          submittedOverrides: {
            name: 'Keep Me',
            docUrl: 'https://custom-doc.example.com',
            scripts: [{ src: 'a.js' }]
          },
          actor: { actor: 'admin' }
        });

        const cleared = await updateDomainConfig({
          domain: 'site',
          expectedRevision: 1,
          submittedOverrides: { scripts: [] },
          actor: { actor: 'admin' }
        });

        expect(cleared.overrides.scripts).toBeUndefined();
        expect(cleared.overrides.name).toBe('Keep Me');
        expect(cleared.overrides.docUrl).toBe('https://custom-doc.example.com');

        let doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
        expect(doc?.explicitDefaultPaths).toContain('scripts');

        // 后续局部保存不能丢掉此前“明确清空”的意图
        await updateDomainConfig({
          domain: 'site',
          expectedRevision: 2,
          submittedOverrides: { name: 'Keep Me Too' },
          actor: { actor: 'admin' }
        });

        doc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
        const docOverrides = doc?.overrides as Record<string, unknown> | undefined;
        expect(docOverrides?.scripts).toBeUndefined();
        expect(doc?.explicitDefaultPaths).toContain('scripts');
        expect(docOverrides?.name).toBe('Keep Me Too');
      });

      it('leaves existing overrides unchanged when submitting an empty object', async () => {
        await updateDomainConfig({
          domain: 'site',
          expectedRevision: 0,
          submittedOverrides: { name: 'Unchanged' },
          actor: { actor: 'admin' }
        });

        const updated = await updateDomainConfig({
          domain: 'site',
          expectedRevision: 1,
          submittedOverrides: {},
          actor: { actor: 'admin' }
        });

        expect(updated.revision).toBe(2);
        expect(updated.overrides.name).toBe('Unchanged');
        expect(updated.effectiveConfig.name).toBe('Unchanged');
      });

      it('drops deprecated existing fields without blocking a partial save', async () => {
        await getSystemInstanceConfigCollection().insertOne({
          domain: 'site',
          schemaVersion: 1,
          revision: 1,
          overrides: {
            name: 'Legacy Name',
            deprecatedField: 'legacy-value'
          },
          explicitDefaultPaths: [],
          updatedBy: { actor: 'system' }
        });

        const updated = await updateDomainConfig({
          domain: 'site',
          expectedRevision: 1,
          submittedOverrides: { docUrl: 'https://custom-doc.example.com' },
          actor: { actor: 'admin' }
        });

        expect(updated.overrides.name).toBe('Legacy Name');
        expect(updated.overrides.docUrl).toBe('https://custom-doc.example.com');
        expect((updated.overrides as Record<string, unknown>).deprecatedField).toBeUndefined();
      });
    });
  });

  describe('getSystemInstanceConfigSnapshot', () => {
    it('publishes other scopes while retaining a damaged credential for repair', async () => {
      await batchUpdateDomainConfigs({
        items: [
          { domain: 'site', expectedRevision: 0, overrides: { name: 'Published site' } },
          {
            domain: 'providers',
            expectedRevision: 0,
            overrides: { documentParse: { customPdf: { key: 'valid-key' } } }
          }
        ],
        actor: { actor: 'admin' }
      });
      const published = await reloadSystemInstanceConfig();
      const frontend = global.feConfigs;
      const version = global.systemInitBufferId;

      await getSystemInstanceConfigCollection().updateOne(
        { domain: 'site' },
        { $set: { 'overrides.name': 'Unpublished site' }, $inc: { revision: 1 } }
      );
      await getSystemInstanceConfigCollection().updateOne(
        { domain: 'providers' },
        {
          $set: {
            'overrides.documentParse.customPdf.key': {
              secret: `${'0'.repeat(32)}:00:${'0'.repeat(32)}`
            }
          },
          $inc: { revision: 1 }
        }
      );

      await expect(reloadSystemInstanceConfig()).resolves.toBeDefined();
      expect(getSystemInstanceConfig()).not.toBe(published);
      expect(getSystemInstanceConfig().site.name).toBe('Unpublished site');
      expect(getSystemInstanceConfig().providers.documentParse.customPdf.key).toEqual({
        secret: `${'0'.repeat(32)}:00:${'0'.repeat(32)}`
      });
      expect(global.feConfigs).not.toBe(frontend);
      expect(global.systemInitBufferId).not.toBe(version);
    });

    it.each([undefined, { readPreference: 'primary' as const }])(
      'uses the primary for a snapshot with options %j',
      async (options) => {
        const find = vi.spyOn(Object.getPrototypeOf(getSystemInstanceConfigCollection()), 'find');

        try {
          await getSystemInstanceConfigSnapshot(options);
          const instanceConfigCall = find.mock.calls.find(
            (call) => typeof call[0] === 'object' && call[0] !== null && 'domain' in call[0]
          );
          expect(instanceConfigCall).toBeDefined();
          const preference = Reflect.get(Object(instanceConfigCall?.[1]), 'readPreference');
          expect(
            typeof preference === 'string' ? preference : Reflect.get(Object(preference), 'mode')
          ).toBe('primary');
        } finally {
          find.mockRestore();
        }
      }
    );

    it('aggregates overrides across domains into a complete snapshot', async () => {
      await updateDomainConfig({
        domain: 'site',
        expectedRevision: 0,
        submittedOverrides: { name: 'Snapshot Site' },
        actor: { actor: 'system' }
      });

      await updateDomainConfig({
        domain: 'performance',
        expectedRevision: 0,
        submittedOverrides: { workflow: { maxRunTimes: 999 } },
        actor: { actor: 'system' }
      });

      const { snapshot } = await getSystemInstanceConfigSnapshot();
      expect(snapshot.site.name).toBe('Snapshot Site');
      expect(snapshot.performance.workflow.maxRunTimes).toBe(999);
      expect(snapshot.security.csrfEnabled).toBe(true); // default
      expect(snapshot.subservice.agentSandbox.enabled).toBe(false); // default
    });
  });

  describe('batchUpdateDomainConfigs (cross-domain atomic transaction)', () => {
    it('rejects client ciphertext wrappers without changing any domain or its existing ciphertext', async () => {
      await batchUpdateDomainConfigs({
        items: [
          { domain: 'site', expectedRevision: 0, overrides: { name: 'Before' } },
          {
            domain: 'providers',
            expectedRevision: 0,
            overrides: { documentParse: { customPdf: { key: 'original-key' } } }
          }
        ],
        actor: { actor: 'admin' }
      });
      const before = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
      const ciphertext = { secret: encryptSecret('injected-key') };

      await expect(
        batchUpdateDomainConfigs({
          items: [
            { domain: 'site', expectedRevision: 1, overrides: { name: 'Must not save' } },
            {
              domain: 'providers',
              expectedRevision: 1,
              overrides: { documentParse: { customPdf: { key: ciphertext } } }
            }
          ],
          actor: { actor: 'admin' }
        })
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);

      expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toMatchObject({
        revision: 1,
        overrides: { name: 'Before' }
      });
      const after = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
      expect(after?.revision).toBe(1);
      expect(after?.overrides).toEqual(before?.overrides);
      expect((await getDomainConfig('providers')).effectiveConfig.documentParse.customPdf.key).toBe(
        'original-key'
      );
    });

    it('rolls back already written secret and ordinary scopes on a later transaction conflict', async () => {
      await batchUpdateDomainConfigs({
        items: [
          { domain: 'site', expectedRevision: 0, overrides: { name: 'Before' } },
          {
            domain: 'providers',
            expectedRevision: 0,
            overrides: { documentParse: { customPdf: { key: 'original-key' } } }
          }
        ],
        actor: { actor: 'admin' }
      });
      const before = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
      // 两次 site 都以 revision 1 预检；第二次写入时第一个 site 更新已使 revision 变为 2。
      await expect(
        runInTransaction(
          (tx) =>
            batchUpdateDomainConfigs(
              {
                items: [
                  {
                    domain: 'providers',
                    expectedRevision: 1,
                    overrides: { documentParse: { customPdf: { key: 'must-roll-back' } } }
                  },
                  { domain: 'site', expectedRevision: 1, overrides: { name: 'Must roll back' } },
                  { domain: 'site', expectedRevision: 1, overrides: { name: 'Conflict' } }
                ],
                actor: { actor: 'admin' }
              },
              tx
            ),
          { repos: [SystemInstanceConfigRepoToken] }
        )
      ).rejects.toThrow(/Revision conflict/);

      expect(await findOneSystemInstanceConfigDoc({ domain: 'site' })).toMatchObject({
        revision: 1,
        overrides: { name: 'Before' }
      });
      const after = await findOneSystemInstanceConfigDoc({ domain: 'providers' });
      expect(after?.revision).toBe(1);
      expect(after?.overrides).toEqual(before?.overrides);
      expect((await getDomainConfig('providers')).effectiveConfig.documentParse.customPdf.key).toBe(
        'original-key'
      );
    });

    it('atomically saves multiple domains in a single transaction', async () => {
      const updated = await batchUpdateDomainConfigs({
        items: [
          {
            domain: 'site',
            expectedRevision: 0,
            overrides: { name: 'Batch Site' }
          },
          {
            domain: 'auth',
            expectedRevision: 0,
            overrides: { openApiKeyMaxCount: 88 }
          }
        ],
        actor: { actor: 'admin' }
      });

      expect(updated.map((result) => result.domain)).toEqual(['site', 'auth']);
      expect(updated.map((result) => result.revision)).toEqual([1, 1]);
      expect(updated[0].effectiveConfig).toMatchObject({ name: 'Batch Site' });

      const siteDoc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
      const authDoc = await findOneSystemInstanceConfigDoc({ domain: 'auth' });

      expect((siteDoc?.overrides as { name?: unknown } | undefined)?.name).toBe('Batch Site');
      expect(siteDoc?.revision).toBe(1);
      expect(
        (authDoc?.overrides as { openApiKeyMaxCount?: unknown } | undefined)?.openApiKeyMaxCount
      ).toBe(88);
      expect(authDoc?.revision).toBe(1);
    });

    it('merges partial overrides with existing values in batch saves', async () => {
      await batchUpdateDomainConfigs({
        items: [
          {
            domain: 'site',
            expectedRevision: 0,
            overrides: {
              name: 'Batch V1',
              docUrl: 'https://custom-doc.example.com',
              scripts: [{ src: 'a.js' }]
            }
          }
        ],
        actor: { actor: 'admin' }
      });

      const [updated] = await batchUpdateDomainConfigs({
        items: [
          {
            domain: 'site',
            expectedRevision: 1,
            overrides: { name: 'Batch V2' }
          }
        ],
        actor: { actor: 'admin' }
      });

      expect(updated.overrides).toMatchObject({
        name: 'Batch V2',
        docUrl: 'https://custom-doc.example.com',
        scripts: [{ src: 'a.js' }]
      });
      expect(updated.effectiveConfig).toMatchObject({
        docUrl: 'https://custom-doc.example.com',
        scripts: [{ src: 'a.js' }]
      });
    });

    it.each([
      {
        domain: 'performance' as const,
        overrides: { task: { evalConcurrency: 0 } }
      },
      {
        domain: 'providers' as const,
        overrides: { documentParse: { provider: 'customPdf' } }
      },
      {
        domain: 'performance' as const,
        overrides: { workflow: { maxLoopTimes: 1 } }
      }
    ])(
      'reports invalid effective config caused by submitted values as request input errors: $domain $overrides',
      async ({ domain, overrides }) => {
        await expect(
          batchUpdateDomainConfigs({
            items: [{ domain, expectedRevision: 0, overrides }],
            actor: { actor: 'admin' }
          })
        ).rejects.toBeInstanceOf(ApiRequestInputParseError);

        expect(await findOneSystemInstanceConfigDoc({ domain })).toBeNull();
      }
    );

    it('reads an invalid historical value without throwing, reports its save error, and allows a repair even alongside retired keys', async () => {
      await getSystemInstanceConfigCollection().insertOne({
        domain: 'performance',
        schemaVersion: 1,
        revision: 1,
        overrides: {
          streamResume: { ttlSeconds: 10 },
          tracking: { batchUpdateTime: 5 },
          workflow: { maxLoopTimes: -1 }
        }
      });
      expect((await getDomainConfig('performance')).effectiveConfig.workflow.maxLoopTimes).toBe(-1);
      await expect(
        batchUpdateDomainConfigs({
          items: [
            {
              domain: 'performance',
              expectedRevision: 1,
              overrides: { dataset: { documentMaxProcess: 3 } }
            }
          ],
          actor: { actor: 'admin' }
        })
      ).rejects.toMatchObject({
        name: 'ApiRequestInputParseError',
        cause: {
          issues: expect.arrayContaining([
            expect.objectContaining({ path: ['performance', 'workflow', 'maxLoopTimes'] })
          ])
        }
      });
      const [repaired] = await batchUpdateDomainConfigs({
        items: [
          {
            domain: 'performance',
            expectedRevision: 1,
            overrides: { workflow: { maxLoopTimes: 100 } }
          }
        ],
        actor: { actor: 'admin' }
      });
      expect(repaired.effectiveConfig).toMatchObject({ workflow: { maxLoopTimes: 100 } });
      expect(repaired.overrides).not.toHaveProperty('streamResume');
      expect(Reflect.get(repaired.overrides, 'tracking')).toBeUndefined();
    });

    it('rejects external file URLs when security root overrides are corrupted and allows administrator repair', async () => {
      for (const corrupted of ['invalid-domain', ['unexpected'], null]) {
        await clearSystemInstanceConfigCollection();
        await getSystemInstanceConfigCollection().insertOne({
          domain: 'security',
          schemaVersion: 1,
          revision: 2,
          overrides: corrupted
        });

        await reloadSystemInstanceConfig();
        expect(validateFileUrlDomain('https://untrusted.example.com/file.txt')).toBe(false);

        const adminView = await getDomainConfigForAdmin('security');
        expect(adminView.revision).toBe(2);
        expect(adminView.overrides).toEqual({});
      }

      const saved = await updateDomainConfig({
        domain: 'security',
        expectedRevision: 2,
        submittedOverrides: { checkExternalFile: false, fileUrlWhitelist: [] },
        actor: { actor: 'admin' }
      });
      expect(saved.revision).toBe(3);
      await reloadSystemInstanceConfig();
      expect(validateFileUrlDomain('https://untrusted.example.com/file.txt')).toBe(true);
    });

    it('preserves array element defaults across sparse save, re-read, refresh, and public projection', async () => {
      const saved = await updateDomainConfig({
        domain: 'site',
        expectedRevision: 0,
        submittedOverrides: {
          navbarItems: [
            {
              id: 'nav-1',
              name: 'Docs',
              avatar: '',
              url: 'https://docs.example.test'
            }
          ]
        },
        actor: { actor: 'admin' }
      });
      expect(saved.effectiveConfig.navbarItems).toEqual([
        {
          id: 'nav-1',
          name: 'Docs',
          avatar: '',
          url: 'https://docs.example.test',
          isActive: true
        }
      ]);

      const reread = await getDomainConfig('site');
      expect(reread.effectiveConfig.navbarItems).toEqual(saved.effectiveConfig.navbarItems);

      const refreshed = await reloadSystemInstanceConfig();
      expect(refreshed.site.navbarItems).toEqual(saved.effectiveConfig.navbarItems);
      expect(
        GetSystemInitDataResponseSchema.parse({ feConfigs: global.feConfigs }).feConfigs
          ?.navbarItems
      ).toEqual(saved.effectiveConfig.navbarItems);
    });

    it('rolls back completely if any domain in the batch encounters a revision conflict', async () => {
      // 预先建立 site 文档 revision=1
      await seedSystemInstanceConfigDocs({
        domain: 'site',
        revision: 1,
        overrides: { name: 'Existing Site' },
        updatedBy: { actor: 'system' }
      });

      // 批量提交中 site 期望版本错误（传 0，实际是 1），auth 是新域（期望 0）
      await expect(
        batchUpdateDomainConfigs({
          items: [
            {
              domain: 'auth',
              expectedRevision: 0,
              overrides: { openApiKeyMaxCount: 999 }
            },
            {
              domain: 'site',
              expectedRevision: 0, // conflict!
              overrides: { name: 'Should Not Persist' }
            }
          ],
          actor: { actor: 'admin' }
        })
      ).rejects.toThrow(/Revision conflict/);

      // 确认事务全部回滚：auth 没有被创建，site 没有被修改
      const authDoc = await findOneSystemInstanceConfigDoc({ domain: 'auth' });
      expect(authDoc).toBeNull();

      const siteDoc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
      expect((siteDoc?.overrides as { name?: unknown } | undefined)?.name).toBe('Existing Site');
      expect(siteDoc?.revision).toBe(1);
    });

    describe('subPlans 归一化', () => {
      it('preserves plans while saving payment settings and clears plans by replacing only their subtree', async () => {
        await seedSystemInstanceConfigDocs({
          domain: 'commercial',
          revision: 1,
          overrides: { showCoupon: true, subPlans: { extraDatasetSize: { price: 7 } } }
        });
        await batchUpdateDomainConfigs({
          items: [
            {
              domain: 'commercial',
              expectedRevision: 1,
              overrides: { payFormUrl: 'https://pay.example.test' }
            }
          ],
          actor: { actor: 'admin' }
        });
        expect(
          (
            (await findOneSystemInstanceConfigDoc({ domain: 'commercial' }))?.overrides as
              | { subPlans?: unknown }
              | undefined
          )?.subPlans
        ).toEqual({ extraDatasetSize: { price: 7 } });
        await batchUpdateDomainConfigs({
          items: [],
          subPlans: {},
          subPlansExpectedRevision: 2,
          actor: { actor: 'admin' }
        });
        expect(await findOneSystemInstanceConfigDoc({ domain: 'commercial' })).toMatchObject({
          revision: 3,
          overrides: { subPlans: {}, showCoupon: true, payFormUrl: 'https://pay.example.test' }
        });
        expect(await countSystemInstanceConfigDocs({ domain: 'subPlans' })).toBe(0);
      });
      it('rejects plans submitted through a generic commercial patch', async () => {
        await expect(
          batchUpdateDomainConfigs({
            items: [{ domain: 'commercial', expectedRevision: 0, overrides: { subPlans: {} } }],
            actor: { actor: 'admin' }
          })
        ).rejects.toMatchObject({ statusCode: 400 });
      });

      beforeEach(async () => {
        await connectionMongo.connection.collection('systemconfigs').deleteMany({});
      });

      it('normalizes flat form keys into nested storage shape before persisting', async () => {
        await batchUpdateDomainConfigs({
          items: [],
          subPlans: {
            planDescriptionUrl: 'https://docs.example.com/plans',
            activityExpirationTime: '2030-01-01T00:00:00.000Z',
            extraDatasetSizePrice: 5,
            extraPointsPackages: [{ points: 1000, month: 12, price: 10 }]
          },
          subPlansExpectedRevision: 0,
          actor: { actor: 'admin' }
        });

        const doc = await findOneSystemInstanceConfigDoc({ domain: 'commercial' });
        const subPlans = (doc?.overrides as { subPlans?: Record<string, any> } | undefined)
          ?.subPlans as Record<string, any>;

        // 扁平键不应残留，计费字段必须是嵌套存储形状
        expect(subPlans.extraDatasetSizePrice).toBeUndefined();
        expect(subPlans.extraPointsPackages).toBeUndefined();
        expect(subPlans.extraDatasetSize).toEqual({ price: 5 });
        expect(subPlans.extraPoints).toEqual({
          packages: [{ points: 1000, month: 12, price: 10 }]
        });
        // 字符串日期应被强转为 Date，供 Pro 与 FastGPTConfigFileSchema 消费
        expect(subPlans.activityExpirationTime).toBeInstanceOf(Date);
        expect(subPlans.planDescriptionUrl).toBe('https://docs.example.com/plans');
      });

      it('keeps already-nested keys authoritative over flat duplicates', async () => {
        await batchUpdateDomainConfigs({
          items: [],
          subPlans: {
            extraDatasetSize: { price: 9 },
            extraDatasetSizePrice: 1
          },
          subPlansExpectedRevision: 0,
          actor: { actor: 'admin' }
        });

        const doc = await findOneSystemInstanceConfigDoc({ domain: 'commercial' });
        const subPlans = (doc?.overrides as { subPlans?: Record<string, any> } | undefined)
          ?.subPlans as Record<string, any>;
        expect(subPlans.extraDatasetSize).toEqual({ price: 9 });
      });

      it('rejects malformed subPlans before opening the transaction', async () => {
        // 非法积分包字段应在预校验阶段抛错，域配置完全不落库
        await expect(
          batchUpdateDomainConfigs({
            items: [{ domain: 'site', expectedRevision: 0, overrides: { name: 'X' } }],
            subPlans: {
              extraPointsPackages: [{ points: 'not-a-number', month: 1, price: 1 }]
            },
            subPlansExpectedRevision: 0,
            actor: { actor: 'admin' }
          })
        ).rejects.toThrow();

        const siteDoc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
        expect(siteDoc).toBeNull();
      });

      it('treats NaN from cleared numeric inputs as unconfigured instead of failing the save', async () => {
        // RHF valueAsNumber 对清空输入产出 NaN，等价"未配置"（对齐旧 || 0 容错）
        await batchUpdateDomainConfigs({
          items: [],
          subPlans: { extraDatasetSizePrice: Number.NaN, extraPointsPackages: Number.NaN },
          subPlansExpectedRevision: 0,
          actor: { actor: 'admin' }
        });

        const doc = await findOneSystemInstanceConfigDoc({ domain: 'commercial' });
        // 保存成功即验证 NaN 不再阻断整表校验；嵌套计费字段应保持缺省
        const docOverrides = doc?.overrides as { subPlans?: Record<string, any> } | undefined;
        const subPlans = (docOverrides?.subPlans ?? {}) as Record<string, any>;
        expect(subPlans.extraDatasetSize).toBeUndefined();
        expect(subPlans.extraPoints).toBeUndefined();
      });

      it('wraps invalid subPlans as a request input error for a 400 response', async () => {
        await expect(
          batchUpdateDomainConfigs({
            items: [],
            subPlans: { planDescriptionUrl: 123 },
            subPlansExpectedRevision: 0,
            actor: { actor: 'admin' }
          })
        ).rejects.toMatchObject({ name: 'ApiRequestInputParseError' });
      });

      it('requires subPlansExpectedRevision only when subPlans is provided', async () => {
        await expect(
          batchUpdateDomainConfigs({
            items: [],
            subPlans: { extraDatasetSizePrice: 5 },
            actor: { actor: 'admin' }
          })
        ).rejects.toThrow(/subPlansExpectedRevision is required/);

        await expect(
          batchUpdateDomainConfigs({
            items: [{ domain: 'site', expectedRevision: 0, overrides: { name: 'X' } }],
            subPlansExpectedRevision: 0,
            actor: { actor: 'admin' }
          })
        ).rejects.toThrow(/subPlansExpectedRevision is only allowed/);
      });

      it('rejects a plan save when the commercial item revision differs', async () => {
        await seedSystemInstanceConfigDocs({
          domain: 'commercial',
          revision: 1,
          overrides: { showCoupon: true },
          updatedBy: { actor: 'system' }
        });

        await expect(
          batchUpdateDomainConfigs({
            items: [{ domain: 'commercial', expectedRevision: 1, overrides: {} }],
            subPlans: { extraDatasetSizePrice: 5 },
            subPlansExpectedRevision: 0,
            actor: { actor: 'admin' }
          })
        ).rejects.toThrow(/Revision conflict for subPlans/);

        expect(
          (await findOneSystemInstanceConfigDoc({ domain: 'commercial' }))?.overrides
        ).not.toHaveProperty('subPlans');
        const commercialDoc = await findOneSystemInstanceConfigDoc({
          domain: 'commercial'
        });
        expect(commercialDoc?.revision).toBe(1);
      });

      it('saves plans with a matching commercial revision and preserves commercial overrides', async () => {
        await seedSystemInstanceConfigDocs({
          domain: 'commercial',
          revision: 1,
          overrides: { showCoupon: true },
          updatedBy: { actor: 'system' }
        });

        const results = await batchUpdateDomainConfigs({
          items: [
            {
              domain: 'commercial',
              expectedRevision: 1,
              overrides: { payFormUrl: 'https://pay.example.com' }
            }
          ],
          subPlans: { extraDatasetSizePrice: 5 },
          subPlansExpectedRevision: 1,
          actor: { actor: 'admin' }
        });

        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({ domain: 'commercial', revision: 2 });

        const commercialDoc = await findOneSystemInstanceConfigDoc({
          domain: 'commercial'
        });
        expect(commercialDoc).toMatchObject({
          revision: 2,
          overrides: {
            showCoupon: true,
            payFormUrl: 'https://pay.example.com'
          }
        });

        const planDoc = await findOneSystemInstanceConfigDoc({ domain: 'commercial' });
        expect(planDoc?.overrides).toMatchObject({ subPlans: { extraDatasetSize: { price: 5 } } });
        expect(
          await connectionMongo.connection
            .collection('systemconfigs')
            .countDocuments({ type: 'fastgpt' })
        ).toBe(0);
      });

      it('synthesizes a commercial revision bump for plan-only saves and rejects stale retries', async () => {
        await seedSystemInstanceConfigDocs({
          domain: 'commercial',
          revision: 2,
          overrides: { showCoupon: true },
          updatedBy: { actor: 'system' }
        });

        const results = await batchUpdateDomainConfigs({
          items: [],
          subPlans: { extraDatasetSizePrice: 7 },
          subPlansExpectedRevision: 2,
          actor: { actor: 'admin' }
        });

        // 自动补充的 commercial 更新只用于加锁，不出现在返回结果中
        expect(results).toEqual([]);
        const commercialDoc = await findOneSystemInstanceConfigDoc({
          domain: 'commercial'
        });
        expect(commercialDoc).toMatchObject({
          revision: 3,
          overrides: { showCoupon: true }
        });

        const firstPlan = await findOneSystemInstanceConfigDoc({ domain: 'commercial' });
        expect(firstPlan?.overrides).toMatchObject({
          subPlans: { extraDatasetSize: { price: 7 } }
        });

        await expect(
          batchUpdateDomainConfigs({
            items: [],
            subPlans: { extraDatasetSizePrice: 8 },
            subPlansExpectedRevision: 2,
            actor: { actor: 'admin' }
          })
        ).rejects.toThrow(/Revision conflict/);

        const latestPlan = await findOneSystemInstanceConfigDoc({ domain: 'commercial' });
        expect(latestPlan?.overrides).toMatchObject({
          subPlans: { extraDatasetSize: { price: 7 } }
        });
      });
    });

    it('preserves newly saved explicit default markers even when existing explicitDefaultPaths has 200+ entries', async () => {
      const legacyMarkers = Array.from({ length: 205 }, (_, i) => `legacy.marker.${i}`);
      await seedSystemInstanceConfigDocs({
        domain: 'site',
        schemaVersion: 1,
        revision: 1,
        overrides: { description: 'custom' },
        explicitDefaultPaths: legacyMarkers,
        updatedBy: { actor: 'system' }
      });

      await updateDomainConfig({
        domain: 'site',
        expectedRevision: 1,
        submittedOverrides: { description: '' },
        actor: { actor: 'admin' }
      });

      const siteDoc = await findOneSystemInstanceConfigDoc({ domain: 'site' });
      expect(siteDoc?.overrides).toEqual({});
      expect(siteDoc?.explicitDefaultPaths).toHaveLength(206);
      expect(siteDoc?.explicitDefaultPaths).toContain('description');
    });

    it('normalizes legacy fractional storageSizeGi on admin read and save while rejecting explicit decimals', async () => {
      await getSystemInstanceConfigCollection().insertOne({
        domain: 'subservice',
        schemaVersion: 1,
        revision: 1,
        overrides: { agentSandbox: { common: { storageSizeGi: 1.5, devStorageSizeGi: 0.5 } } }
      });
      const admin = await getDomainConfigForAdmin('subservice');
      const norm = { agentSandbox: { common: { storageSizeGi: 2, devStorageSizeGi: 1 } } };
      expect(admin).toMatchObject({ overrides: norm, effectiveConfig: norm });
      const save = (expectedRevision: number, submittedOverrides: Record<string, unknown>) =>
        updateDomainConfig({
          domain: 'subservice',
          expectedRevision,
          submittedOverrides,
          actor: { actor: 'admin' }
        });
      await expect(
        save(1, { agentSandbox: { common: { storageSizeGi: 1.5 } } })
      ).rejects.toBeInstanceOf(ApiRequestInputParseError);
      const saved = await save(1, { mcp: { enabled: true } });
      expect(saved.effectiveConfig).toMatchObject({ ...norm, mcp: { enabled: true } });
      const resent = await save(2, { ...admin.overrides, mcp: { enabled: false } });
      expect(resent.effectiveConfig).toMatchObject({ ...norm, mcp: { enabled: false } });
    });

    it('reads and saves legacy site config with string explicitDefaultPaths while preserving revision', async () => {
      await getSystemInstanceConfigCollection().insertOne({
        domain: 'site',
        schemaVersion: 1,
        revision: 4,
        overrides: { publicUrl: 'https://legacy-site.test', name: 'Legacy Site' },
        explicitDefaultPaths: 'legacy-corrupted-string'
      });

      const form = await systemInstanceConfig.readForEdit('site');
      expect(form.revision).toBe(4);
      expect(form.overrides).toMatchObject({ publicUrl: 'https://legacy-site.test' });
      expect(form.effectiveConfig).toMatchObject({ publicUrl: 'https://legacy-site.test' });

      const saved = await updateDomainConfig({
        domain: 'site',
        expectedRevision: form.revision,
        submittedOverrides: { publicUrl: 'https://updated-site.test' },
        actor: { actor: 'admin' }
      });
      expect(saved.revision).toBe(5);
      expect(saved.overrides).toMatchObject({
        publicUrl: 'https://updated-site.test',
        name: 'Legacy Site'
      });

      const stored = await findOneSystemInstanceConfigDoc({ domain: 'site' });
      expect(stored).toMatchObject({
        domain: 'site',
        revision: 5,
        overrides: { publicUrl: 'https://updated-site.test', name: 'Legacy Site' }
      });
      expect(Array.isArray(stored?.explicitDefaultPaths)).toBe(true);
    });

    it('rejects explicit writes to read-only deprecated fields while preserving existing DB values when updating active fields', async () => {
      await seedSystemInstanceConfigDocs([
        {
          domain: 'auth',
          schemaVersion: 1,
          revision: 1,
          overrides: {
            teamMode: 'multi',
            loginProviders: { sms: { register: { zh: 'LEGACY_REG' } } }
          },
          updatedBy: { actor: 'system' }
        },
        {
          domain: 'performance',
          schemaVersion: 1,
          revision: 1,
          overrides: { dataset: { parseMaxProcess: 7 } },
          updatedBy: { actor: 'system' }
        }
      ]);

      for (const item of [
        { domain: 'auth' as const, overrides: { teamMode: 'single' } },
        {
          domain: 'auth' as const,
          overrides: { loginProviders: { sms: { register: { zh: 'NEW_REG' } } } }
        },
        { domain: 'performance' as const, overrides: { dataset: { parseMaxProcess: 3 } } }
      ]) {
        await expect(
          batchUpdateDomainConfigs({
            items: [{ domain: item.domain, expectedRevision: 1, overrides: item.overrides }],
            actor: { actor: 'admin' }
          })
        ).rejects.toMatchObject({ name: 'ApiRequestInputParseError' });
      }

      const updatedResults = await batchUpdateDomainConfigs({
        items: [
          { domain: 'auth', expectedRevision: 1, overrides: { openApiKeyMaxCount: 250 } },
          {
            domain: 'performance',
            expectedRevision: 1,
            overrides: { dataset: { documentMaxProcess: 6 } }
          }
        ],
        actor: { actor: 'admin' }
      });
      expect(updatedResults).toEqual([
        expect.objectContaining({
          domain: 'auth',
          effectiveConfig: expect.objectContaining({
            openApiKeyMaxCount: 250,
            teamMode: 'multi',
            loginProviders: expect.objectContaining({
              sms: expect.objectContaining({
                register: expect.objectContaining({ zh: 'LEGACY_REG' })
              })
            })
          })
        }),
        expect.objectContaining({
          domain: 'performance',
          effectiveConfig: expect.objectContaining({
            dataset: expect.objectContaining({
              documentMaxProcess: 6,
              parseMaxProcess: 7
            })
          })
        })
      ]);

      const persistedAuth = await getDomainConfig('auth');
      const persistedPerf = await getDomainConfig('performance');
      expect(persistedAuth.effectiveConfig.openApiKeyMaxCount).toBe(250);
      expect(persistedAuth.effectiveConfig.teamMode).toBe('multi');
      expect(persistedAuth.effectiveConfig.loginProviders.sms.register.zh).toBe('LEGACY_REG');
      expect(persistedPerf.effectiveConfig.dataset.documentMaxProcess).toBe(6);
      expect(persistedPerf.effectiveConfig.dataset.parseMaxProcess).toBe(7);
    });
  });
});
