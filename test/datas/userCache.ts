import type { parseHeaderCertRet } from '@test/mocks/request';

let fakeUsers: Record<string, parseHeaderCertRet> = {};

/** 获取测试用户内存缓存，供 `test/datas/users.ts` 按需读写。 */
export const getFakeUserCache = () => fakeUsers;

/** 重置测试用户内存缓存，保持零外部模块依赖供全局测试 setup 直接调用。 */
export const clearFakeUserCache = () => {
  fakeUsers = {};
};
