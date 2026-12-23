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
import { updateModelChannelBindings } from '@fastgpt/service/core/ai/model/channel/binding';
import { findAIModelDocById } from '@test/utils/aiModelFixture';

// 只在显式指定的隔离 Mongo、Redis 和本地转发的 AI Proxy 上运行，不调用上游模型。
describe.runIf(process.env.MODEL_CHANNEL_INTEGRATION === '1')(
  'one-shot channel writes with live AI Proxy',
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
        name: 'binding-' + createEntityId(),
        type: 1,
        key: 'test-only',
        models: []
      });
      owned.push(id);
      return id;
    };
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

    it('keeps successful bindings and mappings when another channel is unavailable', async () => {
      const offline = await createChannel();
      const healthy = await createChannel();
      const name = 'm-' + createEntityId();
      const next = name + '-new';
      const update = client.update;
      const writes = vi.spyOn(client, 'update').mockImplementation(async (id, patch) => {
        if (id === offline) throw new Error('offline');
        return update(id, patch);
      });
      const { modelId } = await createModel({
        modelData: draft(name),
        channelIds: [offline, healthy]
      });
      expect(writes).toHaveBeenCalledTimes(2);
      expect((await client.get(offline)).models ?? []).toEqual([]);
      expect((await client.get(healthy)).models).toEqual([name]);
      await update(healthy, { model_mapping: { [name]: 'upstream' } });
      await updateModel({ modelId, modelData: draft(next) });
      expect(await client.get(healthy)).toMatchObject({
        models: [next],
        model_mapping: { [next]: 'upstream' }
      });
      await deleteModels({ modelIds: [modelId] });
      expect(writes.mock.calls.filter(([id]) => id === offline)).toHaveLength(1);
      expect((await client.get(healthy)).models ?? []).toEqual([]);
      expect((await client.get(healthy)).model_mapping ?? {}).toEqual({});
      expect(await findAIModelDocById(modelId)).not.toHaveProperty('pendingChannelChanges');
    });

    it.each(['delta', 'full'])('never replays stale names after a manual %s edit', async (via) => {
      const id = await createChannel();
      const a = 'm-' + createEntityId();
      const b = a + '-b';
      const c = a + '-c';
      const { modelId } = await createModel({ modelData: draft(a), channelIds: [id] });
      const scope = { channelType: 'system' as const, tmbId: '' };
      const writes = vi.spyOn(client, 'update').mockRejectedValueOnce(new Error('rename failed'));
      await updateModel({ modelId, modelData: draft(b) });
      await updateModelChannelBindings({ ...scope, model: b, addChannelIds: [id] });
      expect((await client.get(id)).models).toEqual([a, b]);
      // 第二次改名只动 B，保留第一次没迁移成功的 A。
      await updateModel({ modelId, modelData: draft(c) });
      expect((await client.get(id)).models).toEqual([a, c]);
      await updateChannel({
        ...scope,
        id,
        channelData: via === 'delta' ? { removeModels: [a] } : { models: [c] }
      });
      await updateModel({ modelId, modelData: { ...draft(c), name: 'new label' } });
      expect((await client.get(id)).models).toEqual([c]);
      expect(writes).toHaveBeenCalledTimes(4);
    });

    it('does not roll back a lost receipt or hide a rejected manual unlink', async () => {
      const id = await createChannel();
      const name = 'm-' + createEntityId();
      const update = client.update;
      const writes = vi.spyOn(client, 'update').mockImplementationOnce(async (channelId, patch) => {
        await update(channelId, patch);
        throw new AxiosError('lost response', 'ECONNRESET');
      });
      const { modelId } = await createModel({ modelData: draft(name), channelIds: [id] });
      expect(writes).toHaveBeenCalledTimes(1);
      expect(await findAIModelDocById(modelId)).not.toHaveProperty('pendingChannelChanges');
      const error = new Error('manual unlink rejected');
      writes.mockRejectedValueOnce(error);
      await expect(
        updateModelChannelBindings({
          channelType: 'system',
          tmbId: '',
          model: name,
          removeChannelIds: [id]
        })
      ).rejects.toBe(error);
      expect((await client.get(id)).models).toEqual([name]);
    });

    it('leaves a reassigned name untouched when a rename reaches the channel late', async () => {
      const id = await createChannel();
      const data = draft('m-' + createEntityId());
      const { modelId } = await createModel({ modelData: data, channelIds: [id] });
      const list = client.listAll;
      vi.spyOn(client, 'listAll').mockImplementationOnce(async () => {
        await createModel({ modelData: data, channelIds: [id] });
        return list();
      });
      const next = data.model + '-updated';
      await updateModel({ modelId, modelData: draft(next) });
      expect((await findAIModelDocById(modelId))?.model).toBe(next);
      expect((await client.get(id)).models).toEqual([data.model]);
    });

    it('keeps a failed deletion local to one channel and skips a reused name', async () => {
      const offline = await createChannel();
      const healthy = await createChannel();
      const data = draft('m-' + createEntityId());
      const { modelId } = await createModel({ modelData: data, channelIds: [offline, healthy] });
      const update = client.update;
      const writes = vi.spyOn(client, 'update').mockImplementation(async (id, patch) => {
        if (id === offline) throw new Error('failed removal');
        return update(id, patch);
      });
      await deleteModels({ modelIds: [modelId] });
      expect(writes).toHaveBeenCalledTimes(2);
      expect((await client.get(offline)).models).toEqual([data.model]);
      expect((await client.get(healthy)).models ?? []).toEqual([]);
      expect((await findAIModelDocById(modelId))?.deleteTime).toBeInstanceOf(Date);
      writes.mockRestore();

      // 删除提交后、锁内清理前同名重建，原有引用不能误删。
      const second = await createModel({ modelData: data });
      const list = client.listAll;
      vi.spyOn(client, 'listAll').mockImplementationOnce(async () => {
        await createModel({ modelData: data });
        return list();
      });
      await deleteModels({ modelIds: [second.modelId] });
      expect((await client.get(offline)).models).toEqual([data.model]);
    });

    it('audits only confirmed template additions and never retries failed channels', async () => {
      const id = await createChannel();
      const missing = await createChannel();
      await client.delete(missing);
      owned.splice(owned.indexOf(missing), 1);
      const data = draft('m-' + createEntityId());
      await createModel({ modelData: data });
      vi.spyOn(templates, 'refreshModelTemplates').mockResolvedValue([data]);
      vi.spyOn(auditUtil, 'resolvePersistentAdminAuditTmbId').mockImplementation(
        async ({ fallbackTmbId }) => fallbackTmbId
      );
      const auditLog = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
      const writes = vi.spyOn(client, 'update');
      await createModelsFromTemplates({
        templates: [{ model: data.model, type: data.type }],
        channelIds: [missing, id],
        audit: { userId: createEntityId(), teamId: createEntityId(), tmbId: createEntityId() }
      });
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await client.get(id)).models).toEqual([data.model]);
      expect(auditLog).toHaveBeenCalledTimes(1);
    });

    it('keeps same-name models in other buckets when deleting a team model', async () => {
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
        await deleteModels({ ...owner, modelIds: [modelId] });
        expect((await group.get(id)).models ?? []).toEqual([]);
        expect((await client.get(systemId)).models).toEqual([name]);
      } finally {
        await group.delete(id);
      }
    });

    it('keeps imported models when the single batch PUT fails', async () => {
      const id = await createChannel();
      const models = [draft('m-' + createEntityId()), draft('m-' + createEntityId())];
      const writes = vi.spyOn(client, 'update').mockRejectedValueOnce(new Error('batch failed'));
      const { results } = await importFromChannel({
        channelId: id,
        channelType: 'system',
        teamId: createEntityId(),
        tmbId: createEntityId(),
        models
      });
      expect(results.map((item) => item.status)).toEqual(['failed', 'failed']);
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await client.get(id)).models ?? []).toEqual([]);
      for (const item of results) {
        expect(item.modelId).toBeDefined();
        const row = await findAIModelDocById(item.modelId!);
        expect(row?.model).toBe(item.model);
        expect(row).not.toHaveProperty('pendingChannelChanges');
      }
    });
  }
);
