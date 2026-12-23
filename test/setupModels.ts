import {
  createDefaultTestModelHandle,
  publishModelTestHandle,
  syncModelTestHandleToRedis
} from './modelCache';

export default async function setupModels() {
  // 测试静态目录对应空数据库的初始修订号；目录集成测试显式写入并刷新真实快照。
  const handle = createDefaultTestModelHandle();
  await syncModelTestHandleToRedis(handle);
  publishModelTestHandle(handle, { syncRedis: false });
}
