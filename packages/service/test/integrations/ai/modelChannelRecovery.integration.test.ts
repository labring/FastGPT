import { AxiosError } from 'axios';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { closeRedisRuntime, configureRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { aiProxyClient } from '@fastgpt/service/thirdProvider/aiproxy/client';
import { getMemberGroupId } from '@fastgpt/service/thirdProvider/aiproxy/group';
import { getAIProxyAdminConfig } from '@fastgpt/service/thirdProvider/aiproxy/config';
import {
  createModel,
  createModelsFromTemplates,
  updateModel,
  deleteModels
} from '@fastgpt/service/core/ai/model/service';
import * as templates from '@fastgpt/service/core/ai/model/template';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import { updateChannel } from '@fastgpt/service/core/ai/model/channel/service';
import { importFromChannel } from '@fastgpt/service/core/ai/model/importFromChannel';
import { recoverModelChannelChanges } from '@fastgpt/service/core/ai/model/channel/recovery';
import { updateModelChannelBindings } from '@fastgpt/service/core/ai/model/channel/binding';
import { findAIModelDocById, findAIModelDocs } from '@test/utils/aiModelFixture';

// 只在显式指定的隔离 Mongo、Redis 和本地转发的 AI Proxy 上运行，不调用上游模型。
describe.runIf(process.env.MODEL_CHANNEL_INTEGRATION === '1')(
  'model channel recovery with live AI Proxy',
  () => {
    const client = aiProxyClient.system.channels;
    const owned: number[] = [];
    const draft = (model: string) => ({
      scope: ModelScopeEnum.system as const,
      type: ModelTypeEnum.llm as const,
      provider: 'OpenAI',
      model,
      name: model,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    });
    const createChannel = async () => {
      const { id } = await client.create({
        name: 'recovery-' + createEntityId(),
        type: 1,
        key: 'test-only',
        models: []
      });
      owned.push(id);
      return id;
    };
    const run = () => recoverModelChannelChanges(() => {});
    const pending = async (modelId: string) =>
      (await findAIModelDocById(modelId))?.pendingChannelChanges;
    beforeAll(async () => {
      if (
        !process.env.REDIS_INTEGRATION_URL ||
        !process.env.FASTGPT_TEST_MONGODB_URI ||
        new URL(getAIProxyAdminConfig().baseUrl).hostname !== '127.0.0.1'
      )
        throw new Error('Dedicated test services required');
      await closeRedisRuntime();
      configureRedisRuntime({ redisUrl: process.env.REDIS_INTEGRATION_URL });
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await Promise.all(owned.splice(0).map((id) => client.delete(id)));
    });
    afterAll(async () => {
      await closeRedisRuntime();
    });

    it('retries only the missing binding, honors a manual unlink, and clears the last mapping on deletion', async () => {
      const a = await createChannel();
      const b = await createChannel();
      const name = 'm-' + createEntityId();
      const next = name + '-new';
      const update = client.update;
      const writes = vi.spyOn(client, 'update').mockImplementation(async (id, patch) => {
        if (id === b) throw new Error('channel offline');
        return update(id, patch);
      });
      const { modelId } = await createModel({ modelData: draft(name), channelIds: [a, b] });
      expect((await client.get(a)).models).toContain(name);
      expect(await pending(modelId)).toBeDefined();
      writes.mockRestore();
      await updateModelChannelBindings({
        channelType: 'system',
        tmbId: '',
        model: name,
        removeChannelIds: [a]
      });
      await run();
      expect((await client.get(a)).models ?? []).not.toContain(name);
      expect((await client.get(b)).models).toEqual([name]);
      expect(await pending(modelId)).toBeUndefined();

      await client.update(b, { model_mapping: { [name]: 'upstream' } });
      vi.spyOn(client, 'update').mockRejectedValueOnce(new Error('rename failed'));
      await updateModel({ modelId, modelData: draft(next) });
      expect(await pending(modelId)).toMatchObject({ previousModels: [name] });
      await run();
      expect(await client.get(b)).toMatchObject({
        models: [next],
        model_mapping: { [next]: 'upstream' }
      });
      vi.spyOn(client, 'update').mockRejectedValueOnce(new Error('cleanup failed'));
      await deleteModels({ modelIds: [modelId] });
      expect(await pending(modelId)).toBeDefined();
      await run();
      const channel = await client.get(b);
      expect(channel.models ?? []).toEqual([]);
      expect(channel.model_mapping ?? {}).toEqual({});
      expect(await pending(modelId)).toBeUndefined();
    });

    it.each([false, true])(
      'honors a channel unlink by old name unless reused (reused=%s)',
      async (reused) => {
        const id = await createChannel();
        const original = draft('m-' + createEntityId());
        const renamed = draft(original.model + '-next');
        const update = client.update;
        vi.spyOn(client, 'update')
          .mockImplementationOnce(async (channelId, patch) => {
            await update(channelId, patch);
            throw new Error('receipt lost');
          })
          .mockRejectedValueOnce(new Error('rename failed'));
        const { modelId } = await createModel({ modelData: original, channelIds: [id] });
        await updateModel({ modelId, modelData: renamed });
        if (reused) await createModel({ modelData: original });
        expect((await client.get(id)).models).toEqual([original.model]);
        await updateChannel({
          id,
          channelType: 'system',
          tmbId: '',
          channelData: { removeModels: [original.model] }
        });
        expect((await client.get(id)).models ?? []).toEqual([]);
        await run();
        expect((await client.get(id)).models ?? []).toEqual(reused ? [renamed.model] : []);
        expect(await pending(modelId)).toBeUndefined();
      }
    );

    it('keeps later renames and new bindings moving while the first channel is offline', async () => {
      const offline = await createChannel();
      const healthy = await createChannel();
      const delayed = await createChannel();
      const name = 'm-' + createEntityId();
      const update = client.update;
      let creating = true;
      let delayBinding = true;
      const writes = vi.spyOn(client, 'update').mockImplementation(async (id, patch) => {
        if ((!creating && id === offline) || (delayBinding && id === delayed))
          throw new Error('channel unavailable');
        return update(id, patch);
      });
      const { modelId } = await createModel({
        modelData: draft(name),
        channelIds: [offline, healthy, delayed]
      });
      creating = false;
      await updateModel({ modelId, modelData: draft(name + '-b') });
      expect((await client.get(healthy)).models).toEqual([name + '-b']);
      delayBinding = false;
      const next = draft(name + '-c');
      await updateModel({ modelId, modelData: next });
      await run();
      expect((await client.get(offline)).models).toEqual([name]);
      expect((await client.get(healthy)).models).toEqual([next.model]);
      expect((await client.get(delayed)).models).toEqual([next.model]);
      expect(await pending(modelId)).toBeDefined();
      writes.mockRestore();
      await run();
      expect((await client.get(offline)).models).toEqual([next.model]);
      expect(await pending(modelId)).toBeUndefined();
    });

    it('cleans healthy channels while the first deletion keeps failing', async () => {
      const ids = [await createChannel(), await createChannel()];
      const modelIds = [];
      for (const id of ids) {
        const { modelId } = await createModel({
          modelData: draft('m-' + createEntityId()),
          channelIds: [id]
        });
        modelIds.push(modelId);
      }
      const update = client.update;
      let blocked: number | undefined;
      const writes = vi.spyOn(client, 'update').mockImplementation(async (id, patch) => {
        blocked ??= id;
        if (id === blocked) throw new Error('channel unavailable');
        return update(id, patch);
      });
      await deleteModels({ modelIds });
      const healthy = ids.find((id) => id !== blocked)!;
      expect((await client.get(healthy)).models ?? []).toEqual([]);
      await run();
      expect(writes.mock.calls.filter(([id]) => id === healthy)).toHaveLength(1);
      expect(await pending(modelIds[ids.indexOf(blocked!)])).toBeDefined();
      writes.mockRestore();
      await run();
      for (const modelId of modelIds) expect(await pending(modelId)).toBeUndefined();
    });

    it('audits each template addition once after a lost response and a partial retry', async () => {
      const first = await createChannel();
      const second = await createChannel();
      const modelData = draft('m-' + createEntityId());
      const { modelId } = await createModel({ modelData });
      vi.spyOn(templates, 'refreshModelTemplates').mockResolvedValue([modelData]);
      vi.spyOn(auditUtil, 'resolvePersistentAdminAuditTmbId').mockImplementation(
        async ({ fallbackTmbId }) => fallbackTmbId
      );
      const auditLog = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
      const writes = vi.spyOn(client, 'update').mockRejectedValue(new Error('unavailable'));
      const actors = [first, second].map(() => ({
        userId: createEntityId(),
        teamId: createEntityId(),
        tmbId: createEntityId()
      }));
      for (const [index, channelId] of [first, second].entries()) {
        await createModelsFromTemplates({
          templates: [{ model: modelData.model, type: modelData.type }],
          channelIds: [channelId],
          audit: actors[index]
        });
      }
      expect(auditLog).not.toHaveBeenCalled();
      writes.mockRestore();
      const update = client.update;
      vi.spyOn(client, 'update').mockImplementation(async (id, patch) => {
        // 一个渠道已写入但回执丢失，另一个实际未写入。仅确认生效的增量应进入审计。
        if (id === first) await update(id, patch);
        throw new AxiosError('connection interrupted', 'ECONNRESET');
      });
      await run();
      expect(auditLog).toHaveBeenCalledTimes(1);
      vi.mocked(client.update).mockRestore();
      await run();
      await run();
      expect(auditLog).toHaveBeenCalledTimes(2);
      for (const [index, channelId] of [first, second].entries()) {
        const channel = await client.get(channelId);
        expect(channel.models).toEqual([modelData.model]);
        expect(auditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            tmbId: actors[index].tmbId,
            params: { addedChannels: [channel.name] }
          })
        );
      }
      expect(await pending(modelId)).toBeUndefined();
    });

    it('keeps a recreated name and does not submit another PUT after losing a receipt', async () => {
      const id = await createChannel();
      const modelData = draft('m-' + createEntityId());
      const update = client.update;
      const writes = vi.spyOn(client, 'update').mockImplementationOnce(async (id, patch) => {
        await update(id, patch);
        throw new Error('receipt lost');
      });
      const first = await createModel({ modelData, channelIds: [id] });
      expect(await pending(first.modelId)).toBeDefined();
      await run();
      expect(writes).toHaveBeenCalledTimes(1);
      expect(await pending(first.modelId)).toBeUndefined();
      writes.mockRejectedValueOnce(new Error('unavailable'));
      await deleteModels({ modelIds: [first.modelId] });
      expect(await pending(first.modelId)).toBeDefined();
      const second = await createModel({ modelData, channelIds: [id] });
      expect(second.modelId).not.toBe(first.modelId);
      await run();
      expect((await client.get(id)).models).toEqual([modelData.model]);
      expect(await pending(first.modelId)).toBeUndefined();
    });

    it('serializes a deletion with a binding already sent but not visible in the channel list', async () => {
      const id = await createChannel();
      const modelData = draft('m-' + createEntityId());
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const update = client.update;
      vi.spyOn(client, 'update').mockImplementationOnce(async (id, patch) => {
        started.resolve();
        await finish.promise;
        await update(id, patch);
      });
      const creating = createModel({ modelData, channelIds: [id] });
      await started.promise;
      const [record] = await findAIModelDocs({ model: modelData.model });
      const list = client.listAll;
      const listed = Promise.withResolvers<void>();
      vi.spyOn(client, 'listAll').mockImplementationOnce(async () => {
        const snapshot = await list();
        listed.resolve();
        return snapshot;
      });
      const deleting = deleteModels({ modelIds: [record._id] });
      try {
        await Promise.race([listed.promise, deleting]);
      } finally {
        finish.resolve();
      }
      await Promise.all([creating, deleting]);
      await run();
      expect((await client.get(id)).models ?? []).not.toContain(modelData.model);
      expect(await pending(record._id)).toBeUndefined();
    });

    it('keeps same-name models in other buckets when recovering a team deletion', async () => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const owner = { channelType: 'team' as const, teamId, tmbId };
      const group = aiProxyClient.group(getMemberGroupId(tmbId)).channels;
      const name = 'm-' + createEntityId();
      const systemId = await createChannel();
      await createModel({ modelData: draft(name), channelIds: [systemId] });
      const { id } = await group.create({
        name: 'group-' + createEntityId(),
        type: 1,
        key: 'test-only',
        models: []
      });
      try {
        const { modelId } = await createModel({
          ...owner,
          modelData: { ...draft(name), scope: ModelScopeEnum.team },
          channelIds: [id]
        });
        expect((await group.get(id)).models).toEqual([name]);
        vi.spyOn(aiProxyClient, 'put').mockRejectedValueOnce(new Error('temporary failure'));
        await deleteModels({ ...owner, modelIds: [modelId] });
        expect(await pending(modelId)).toBeDefined();
        await run();
        expect((await group.get(id)).models ?? []).toEqual([]);
        expect((await client.get(systemId)).models).toEqual([name]);
        expect(await pending(modelId)).toBeUndefined();
      } finally {
        await group.delete(id);
      }
    });

    it('recovers an imported batch after a failed PUT', async () => {
      const id = await createChannel();
      const models = [draft('m-' + createEntityId()), draft('m-' + createEntityId())];
      vi.spyOn(client, 'update').mockRejectedValueOnce(new Error('batch failed'));
      const { results } = await importFromChannel({
        channelId: id,
        channelType: 'system',
        teamId: createEntityId(),
        tmbId: createEntityId(),
        models
      });
      expect(results.map((item) => item.status)).toEqual(['failed', 'failed']);
      await run();
      expect((await client.get(id)).models.sort()).toEqual(models.map((item) => item.model).sort());
      for (const item of results) {
        expect(item.modelId).toBeDefined();
        if (item.modelId) expect(await pending(item.modelId)).toBeUndefined();
      }
      const list = vi.spyOn(client, 'listAll');
      const writes = vi.spyOn(client, 'update').mockClear();
      await deleteModels({
        modelIds: results.flatMap((item) => (item.modelId ? [item.modelId] : []))
      });
      expect(list).toHaveBeenCalledTimes(1);
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await client.get(id)).models ?? []).toEqual([]);
    });
  }
);
