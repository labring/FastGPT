import { describe, expect, it } from 'vitest';
import updateHandler from '@/pages/api/core/app/update';
import listV2Handler from '@/pages/api/core/app/listV2';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type {
  ListAppV2BodyType,
  ListAppV2ResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('unknown app.type read degradation and write fail-closed boundaries', () => {
  it('degrades unknown app.type in listV2 while failing closed on write/auth paths for owner and root', async () => {
    const { owner } = await getFakeUsers(1);
    const app = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple,
      name: 'Future Type App'
    });
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: { $set: { type: 'future_app_type' } }
    });

    const listRes = await Call<ListAppV2BodyType, Record<string, never>, ListAppV2ResponseType>(
      listV2Handler,
      {
        auth: owner,
        body: { appIds: [String(app._id)] }
      }
    );
    expect(listRes.code).toBe(200);
    expect(listRes.data.total).toBe(1);
    expect(listRes.data.list[0]).toMatchObject({
      _id: String(app._id),
      name: 'Future Type App',
      type: UNKNOWN_ENUM_VALUE
    });

    const ownerUpdateRes = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(app._id) },
      body: { name: 'Should Not Overwrite' }
    });
    expect(ownerUpdateRes.code).not.toBe(200);

    const rootUpdateRes = await Call(updateHandler, {
      auth: { ...owner, isRoot: true },
      query: { appId: String(app._id) },
      body: { name: 'Root Should Not Overwrite' }
    });
    expect(rootUpdateRes.code).not.toBe(200);

    // 写契约拒绝直接写入未知 app.type（在 parseApiInput 边界拦截，即使针对已知类型应用也不可写入）。
    const knownApp = await insertAppDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: AppTypeEnum.simple,
      name: 'Known Type App'
    });
    const badTypeBodyRes = await Call(updateHandler, {
      auth: owner,
      query: { appId: String(knownApp._id) },
      body: { type: 'future_app_type' }
    });
    expect(badTypeBodyRes.code).toBe(500);
    expect(badTypeBodyRes.error).toBeDefined();
  });
});
