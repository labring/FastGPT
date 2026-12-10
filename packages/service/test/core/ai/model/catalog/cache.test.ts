import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { Types } from '@fastgpt/service/common/mongo';
import {
  clearTeamModelCatalogCache,
  getScopedTeamModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { runModelTransaction } from '@fastgpt/service/core/ai/model/catalog/transaction';
import { clearAIModelCollections, createAIModel } from '@test/utils/aiModelFixture';
import { beforeEach, describe, expect, it } from 'vitest';

const teamId = new Types.ObjectId().toString();
const context = { scope: ModelScopeEnum.team, teamId } as const;
const modelData = {
  scope: ModelScopeEnum.team,
  teamId,
  tmbId: new Types.ObjectId().toString(),
  type: ModelTypeEnum.llm as const,
  provider: 'OpenAI',
  model: 'team-model',
  name: 'Initial',
  isActive: true,
  config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
};
const systemHandle = createModelHandle({
  models: [],
  defaultModels: {},
  configuredDefaultModelIds: {},
  version: 'system',
  revision: 0
});

beforeEach(async () => {
  await clearAIModelCollections();
  clearTeamModelCatalogCache();
});

describe('scoped team catalog cache', () => {
  it('observes another instance write without any local invalidation call', async () => {
    const model = await runModelTransaction(context, (tx) => createAIModel(modelData, tx));
    const first = await getScopedTeamModelHandle({ teamId, systemHandle });
    expect(await getScopedTeamModelHandle({ teamId, systemHandle })).toBe(first);
    await runModelTransaction(context, (tx) =>
      injectRepo(AIModelRepoToken).updateConfigInScope({
        modelId: model._id,
        scope: context,
        patch: { set: { name: 'Remote change' } },
        tx
      })
    );
    const second = await getScopedTeamModelHandle({ teamId, systemHandle });
    expect(second).not.toBe(first);
    expect(second.getTeamModels()[0].name).toBe('Remote change');
  });
  it('keeps unrelated teams cached and never exposes their models', async () => {
    const first = await getScopedTeamModelHandle({ teamId, systemHandle });
    const otherTeamId = new Types.ObjectId().toString();
    await runModelTransaction({ scope: ModelScopeEnum.team, teamId: otherTeamId }, (tx) =>
      createAIModel({ ...modelData, teamId: otherTeamId }, tx)
    );
    expect(await getScopedTeamModelHandle({ teamId, systemHandle })).toBe(first);
    expect(first.getTeamModels()).toEqual([]);
  });
  it('refreshes disabled system records even when public content version is unchanged', async () => {
    const first = await getScopedTeamModelHandle({ teamId, systemHandle });
    const newerSystem = createModelHandle({
      models: [
        {
          ...modelData,
          modelId: new Types.ObjectId().toString(),
          scope: ModelScopeEnum.system,
          isActive: false
        }
      ],
      defaultModels: {},
      configuredDefaultModelIds: {},
      revision: 1,
      version: 'system'
    });
    const next = await getScopedTeamModelHandle({ teamId, systemHandle: newerSystem });
    expect(next).not.toBe(first);
    expect(next.getSystemModels()).toHaveLength(1);
  });
});
