import { expect, it } from 'vitest';
import {
  findOneSystemInstanceConfigDoc,
  seedSystemInstanceConfigDocs
} from '@test/utils/systemInstanceConfigFixture';
import {
  getDomainConfig,
  getSystemInstanceConfigSnapshot,
  updateDomainConfig
} from '../../../../common/system/systemInstanceConfig/controller';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';

it('reads legacy fractional limits without persisting them or relaxing new writes', async () => {
  await seedSystemInstanceConfigDocs([
    {
      domain: 'resource',
      revision: 1,
      overrides: { uploadFileMaxSize: 1.5, uploadFileMaxAmount: 2.4 }
    },
    {
      domain: 'commercial',
      revision: 1,
      overrides: { subPlans: { standard: { custom: { maxUploadFileCount: 2.5 } } } }
    }
  ]);
  const { snapshot } = await getSystemInstanceConfigSnapshot();
  expect(snapshot.resource).toMatchObject({ uploadFileMaxSize: 2, uploadFileMaxAmount: 2 });
  expect(snapshot.commercial.subPlans?.standard?.custom?.maxUploadFileCount).toBe(3);
  expect((await getDomainConfig('resource')).overrides.uploadFileMaxSize).toBe(2);
  await expect(
    updateDomainConfig({
      domain: 'resource',
      expectedRevision: 1,
      submittedOverrides: { uploadFileMaxSize: 1.5 },
      actor: { actor: 'admin' }
    })
  ).rejects.toBeInstanceOf(ApiRequestInputParseError);
  expect(await findOneSystemInstanceConfigDoc({ domain: 'resource' })).toMatchObject({
    revision: 1,
    overrides: { uploadFileMaxSize: 1.5 }
  });
  const result = await updateDomainConfig({
    domain: 'resource',
    expectedRevision: 1,
    submittedOverrides: { maxFolderDepth: 5 },
    actor: { actor: 'admin' }
  });
  expect(result.effectiveConfig).toMatchObject({ maxFolderDepth: 5, uploadFileMaxSize: 2 });
});
