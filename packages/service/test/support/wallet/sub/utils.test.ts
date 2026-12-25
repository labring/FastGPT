import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  TeamSubscriptionDTO,
  TeamSubscriptionRepository
} from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import {
  SubTypeEnum,
  SubModeEnum,
  StandardSubLevelEnum
} from '@fastgpt/global/support/wallet/sub/constants';
import type {
  TeamSubSchemaType,
  TeamStandardSubPlanItemType,
  StandSubPlanLevelMapType
} from '@fastgpt/global/support/wallet/sub/type';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { resetDalRepoOverrides } from '../../../utils/dalRepoMock';

vi.hoisted(() => vi.resetModules());

const teamSubRepoOverrides = vi.hoisted(() => ({}) as Partial<TeamSubscriptionRepository>);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamSubscriptionRepository',
    overrides: teamSubRepoOverrides
  });
});

import {
  getPlansCanHideShareBrand,
  buildStandardPlan,
  getStandardPlansConfig,
  getStandardPlanConfig,
  sortStandPlans,
  resolveTeamStandardPlan,
  resolveTeamModelQPMLimitFromPlans,
  initTeamFreePlan,
  getTeamStandPlan,
  getTeamPlanStatus,
  teamPoint,
  teamQPM
} from '@fastgpt/service/support/wallet/sub/utils';

beforeEach(() => {
  global.systemInstanceConfig = createDefaultInstanceConfig();
});

afterEach(() => {
  resetDalRepoOverrides(teamSubRepoOverrides);
});

// Valid ObjectId for testing
const mockTeamId = '507f1f77bcf86cd799439011';
const mockPlanId = '507f1f77bcf86cd799439012';

const baseStandard = {
  _id: mockPlanId,
  teamId: mockTeamId,
  type: SubTypeEnum.standard,
  startTime: new Date('2024-01-01'),
  expiredTime: new Date('2025-01-01'),
  currentMode: SubModeEnum.month,
  nextMode: SubModeEnum.month,
  currentSubLevel: StandardSubLevelEnum.basic,
  nextSubLevel: StandardSubLevelEnum.basic,
  totalPoints: 1000,
  surplusPoints: 500,
  currentExtraDatasetSize: 0
} satisfies TeamSubscriptionDTO & TeamSubSchemaType;

const baseConstants: TeamStandardSubPlanItemType = {
  price: 99,
  name: 'Basic Plan',
  desc: 'Basic description',
  totalPoints: 2000,
  maxTeamMember: 10,
  maxAppAmount: 50,
  maxDatasetAmount: 20,
  maxDatasetSize: 100,
  chatHistoryStoreDuration: 30
};

describe('getPlansCanHideShareBrand', () => {
  const now = new Date('2030-01-01').getTime();
  const activePlan = { ...baseStandard, expiredTime: new Date(now + 1) };
  const standardPlans = { basic: { ...baseConstants, canHideShareBrand: true } };

  it('uses the supplied time and excludes expired or non-standard plans', () => {
    expect(getPlansCanHideShareBrand({ plans: [activePlan], standardPlans, now })).toBe(true);
    expect(
      getPlansCanHideShareBrand({
        plans: [
          { ...activePlan, expiredTime: new Date(now) },
          { ...activePlan, expiredTime: new Date(now - 1) },
          { ...activePlan, expiredTime: null },
          { ...activePlan, expiredTime: undefined },
          { ...activePlan, type: SubTypeEnum.extraPoints }
        ],
        standardPlans,
        now
      })
    ).toBe(false);
  });

  it('requires an explicit entitlement in the selected plan configuration', () => {
    expect(getPlansCanHideShareBrand({ plans: [], standardPlans, now })).toBe(false);
    expect(getPlansCanHideShareBrand({ plans: [activePlan], now })).toBe(false);
    expect(getPlansCanHideShareBrand({ plans: [activePlan], standardPlans: {}, now })).toBe(false);
    expect(
      getPlansCanHideShareBrand({
        plans: [activePlan],
        standardPlans: { basic: baseConstants },
        now
      })
    ).toBe(false);
    expect(
      getPlansCanHideShareBrand({
        plans: [activePlan],
        standardPlans: { basic: { ...baseConstants, canHideShareBrand: false } },
        now
      })
    ).toBe(false);
  });

  it('selects the highest active plan without changing the input order', () => {
    const plans = [activePlan, { ...activePlan, currentSubLevel: StandardSubLevelEnum.advanced }];
    expect(
      getPlansCanHideShareBrand({
        plans,
        standardPlans: {
          ...standardPlans,
          advanced: { ...baseConstants, canHideShareBrand: false }
        },
        now
      })
    ).toBe(false);
    expect(plans.map((plan) => plan.currentSubLevel)).toEqual([
      StandardSubLevelEnum.basic,
      StandardSubLevelEnum.advanced
    ]);
  });

  it.each([
    [true, false, true],
    [false, true, false],
    [undefined, true, true],
    [undefined, false, false]
  ])('applies override %s over configured entitlement %s', (override, configured, expected) => {
    expect(
      getPlansCanHideShareBrand({
        plans: [{ ...activePlan, canHideShareBrandOverride: override }],
        standardPlans: { basic: { ...baseConstants, canHideShareBrand: configured } },
        now
      })
    ).toBe(expected);
  });

  it('uses only the selected active subscription override', () => {
    expect(
      getPlansCanHideShareBrand({
        plans: [
          { ...activePlan, canHideShareBrandOverride: true },
          {
            ...activePlan,
            currentSubLevel: StandardSubLevelEnum.advanced,
            canHideShareBrandOverride: false
          }
        ],
        standardPlans,
        now
      })
    ).toBe(false);
  });
});

describe('getStandardPlansConfig', () => {
  beforeEach(() => {
    // 清理 实例套餐配置
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  it('返回 实例套餐配置.standard 配置', () => {
    const mockStandardPlans: StandSubPlanLevelMapType = {
      [StandardSubLevelEnum.free]: {
        price: 0,
        totalPoints: 100,
        maxTeamMember: 1,
        maxAppAmount: 5,
        maxDatasetAmount: 2,
        chatHistoryStoreDuration: 7,
        maxDatasetSize: 10
      },
      [StandardSubLevelEnum.basic]: {
        price: 99,
        totalPoints: 2000,
        maxTeamMember: 10,
        maxAppAmount: 50,
        maxDatasetAmount: 20,
        chatHistoryStoreDuration: 30,
        maxDatasetSize: 100
      },
      [StandardSubLevelEnum.advanced]: {
        price: 299,
        totalPoints: 10000,
        maxTeamMember: 50,
        maxAppAmount: 200,
        maxDatasetAmount: 100,
        chatHistoryStoreDuration: 90,
        maxDatasetSize: 500
      },
      [StandardSubLevelEnum.custom]: {
        price: 999,
        totalPoints: 50000,
        maxTeamMember: 200,
        maxAppAmount: 1000,
        maxDatasetAmount: 500,
        chatHistoryStoreDuration: 365,
        maxDatasetSize: 2000
      },
      [StandardSubLevelEnum.experience]: {
        price: 0,
        totalPoints: 500,
        maxTeamMember: 3,
        maxAppAmount: 10,
        maxDatasetAmount: 5,
        chatHistoryStoreDuration: 14,
        maxDatasetSize: 30
      },
      [StandardSubLevelEnum.team]: {
        price: 199,
        totalPoints: 5000,
        maxTeamMember: 20,
        maxAppAmount: 100,
        maxDatasetAmount: 50,
        chatHistoryStoreDuration: 60,
        maxDatasetSize: 300
      },
      [StandardSubLevelEnum.enterprise]: {
        price: 599,
        totalPoints: 30000,
        maxTeamMember: 100,
        maxAppAmount: 500,
        maxDatasetAmount: 300,
        chatHistoryStoreDuration: 180,
        maxDatasetSize: 1000
      }
    };

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: mockStandardPlans
    };

    const result = getStandardPlansConfig();
    expect(result).toBe(mockStandardPlans);
    expect(result).toHaveProperty(StandardSubLevelEnum.free);
    expect(result).toHaveProperty(StandardSubLevelEnum.basic);
    expect(result).toHaveProperty(StandardSubLevelEnum.advanced);
  });

  it('实例套餐配置 不存在时返回 undefined', () => {
    const result = getStandardPlansConfig();
    expect(result).toBeUndefined();
  });

  it('实例套餐配置 存在但 standard 不存在时返回 undefined', () => {
    (getTestInstanceConfig().commercial as any).subPlans = {};
    const result = getStandardPlansConfig();
    expect(result).toBeUndefined();
  });
});

describe('unknown standard subscription', () => {
  it('only grants unknown entitlements during their active period without removing history', async () => {
    const now = new Date('2030-01-01').getTime();
    const legacy = {
      ...baseStandard,
      currentSubLevel: 'unknown' as const,
      startTime: new Date(now),
      expiredTime: new Date(now + 1000),
      maxApp: 99,
      canHideShareBrandOverride: true
    };
    const free = {
      ...baseStandard,
      currentSubLevel: StandardSubLevelEnum.free,
      expiredTime: new Date('2099-01-01'),
      maxApp: 1,
      totalPoints: 100,
      surplusPoints: 80
    };
    const standardPlans = { free: baseConstants };
    const plans = [legacy, free];
    const resolve = (time: number) => resolveTeamStandardPlan({ plans, standardPlans, now: time });
    expect(resolve(now - 1).standardPlan).toBe(free);
    expect(resolve(now).standardPlan).toBe(legacy);
    expect(resolve(now + 1000).standardPlan).toBe(free);
    expect(getPlansCanHideShareBrand({ plans, standardPlans, now: now - 1 })).toBe(false);
    expect(plans).toEqual([legacy, free]);

    getTestInstanceConfig().commercial.subPlans = { standard: standardPlans };
    teamSubRepoOverrides.listByTeam = vi
      .fn()
      .mockResolvedValue([
        { ...legacy, startTime: new Date('1999-01-01'), expiredTime: new Date('2000-01-01') },
        free
      ]);
    expect(await getTeamPlanStatus({ teamId: mockTeamId })).toMatchObject({
      standard: { currentSubLevel: 'free', maxAppAmount: 1 },
      totalPoints: 100,
      usedPoints: 20
    });
  });

  it('does not reuse a free balance or QPM across an unknown subscription start', async () => {
    const teamId = '507f1f77bcf86cd799439099';
    const now = Date.now();
    getTestInstanceConfig().commercial.subPlans = { standard: { free: baseConstants } };
    const free = {
      ...baseStandard,
      teamId,
      currentSubLevel: StandardSubLevelEnum.free,
      expiredTime: new Date(now + 86400000),
      surplusPoints: 0,
      requestsPerMinute: 3
    };
    teamSubRepoOverrides.listByTeam = vi.fn().mockResolvedValue([
      free,
      {
        ...free,
        _id: teamId,
        currentSubLevel: 'unknown',
        startTime: new Date(now + 10000),
        surplusPoints: 800,
        requestsPerMinute: 77
      }
    ]);
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      expect(await teamQPM.getTeamQPMLimit(teamId)).toBe(3);
      expect((await teamPoint.getTeamPoints({ teamId })).surplusPoints).toBe(0);
      vi.setSystemTime(now + 10000);
      expect((await teamPoint.getTeamPoints({ teamId })).surplusPoints).toBe(800);
      expect(await teamQPM.getTeamQPMLimit(teamId)).toBe(77);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache an unknown plan balance or QPM beyond its expiry', async () => {
    getTestInstanceConfig().commercial.subPlans = { standard: { free: baseConstants } };
    teamSubRepoOverrides.listByTeam = vi.fn().mockResolvedValue([
      {
        ...baseStandard,
        currentSubLevel: 'unknown',
        requestsPerMinute: 77,
        expiredTime: new Date('2099-01-01')
      }
    ]);
    const points = vi.spyOn(redisCacheAdapter, 'setPair');
    const qpm = vi.spyOn(teamQPM, 'setCachedTeamQPMLimit');
    try {
      expect(await teamQPM.getTeamQPMLimit(mockTeamId)).toBe(77);
      expect(points).not.toHaveBeenCalled();
      expect(qpm).not.toHaveBeenCalled();
    } finally {
      points.mockRestore();
      qpm.mockRestore();
    }
  });

  it('inherits only missing entitlements without changing live configuration or redefining the level', () => {
    const standardPlans = {
      free: { ...baseConstants, name: 'Free', enableSandbox: true, canHideShareBrand: true },
      basic: baseConstants
    };
    const original = structuredClone(standardPlans);
    const plan = {
      ...baseStandard,
      currentSubLevel: 'unknown' as const,
      nextSubLevel: 'unknown' as const,
      maxTeamMember: 0,
      maxApp: null,
      enableSandbox: false,
      expiredTime: new Date('2099-01-01')
    };
    const free = { ...baseStandard, currentSubLevel: StandardSubLevelEnum.free };
    const { resolvedStandard } = resolveTeamStandardPlan({ plans: [free, plan], standardPlans });
    expect(resolvedStandard).toMatchObject({
      currentSubLevel: 'unknown',
      nextSubLevel: 'unknown',
      totalPoints: 1000,
      surplusPoints: 500,
      maxTeamMember: 0,
      maxAppAmount: 50,
      canHideShareBrand: true,
      enableSandbox: false
    });
    expect(resolvedStandard?.name).not.toBe('Free');
    expect(standardPlans).toEqual(original);
    expect(sortStandPlans([plan, free, baseStandard])).toEqual([baseStandard, plan, free]);
  });
});

describe('getStandardPlanConfig', () => {
  beforeEach(() => {
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  it('返回指定 level 的套餐配置', () => {
    const mockBasicPlan: TeamStandardSubPlanItemType = {
      price: 99,
      totalPoints: 2000,
      maxTeamMember: 10,
      maxAppAmount: 50,
      maxDatasetAmount: 20,
      chatHistoryStoreDuration: 30,
      maxDatasetSize: 100
    };

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: mockBasicPlan
      }
    };

    const result = getStandardPlanConfig(StandardSubLevelEnum.basic);
    expect(result).toBe(mockBasicPlan);
    expect(result?.price).toBe(99);
    expect(result?.totalPoints).toBe(2000);
  });

  it('返回 free 级别配置', () => {
    const mockFreePlan: TeamStandardSubPlanItemType = {
      price: 0,
      totalPoints: 100,
      maxTeamMember: 1,
      maxAppAmount: 5,
      maxDatasetAmount: 2,
      chatHistoryStoreDuration: 7,
      maxDatasetSize: 10
    };

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.free]: mockFreePlan
      }
    };

    const result = getStandardPlanConfig(StandardSubLevelEnum.free);
    expect(result).toBe(mockFreePlan);
  });

  it('返回 advanced 级别配置', () => {
    const mockAdvancedPlan: TeamStandardSubPlanItemType = {
      price: 299,
      totalPoints: 10000,
      maxTeamMember: 50,
      maxAppAmount: 200,
      maxDatasetAmount: 100,
      chatHistoryStoreDuration: 90,
      maxDatasetSize: 500
    };

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.advanced]: mockAdvancedPlan
      }
    };

    const result = getStandardPlanConfig(StandardSubLevelEnum.advanced);
    expect(result).toBe(mockAdvancedPlan);
  });

  it('custom 级别缺失字段时继承 advanced，并保留自身覆盖字段', () => {
    const mockAdvancedPlan: TeamStandardSubPlanItemType = {
      ...baseConstants,
      name: 'Advanced Plan',
      totalPoints: 25000,
      maxTeamMember: 50
    };
    const mockCustomPlan = {
      name: 'Custom Plan',
      customFormUrl: 'https://example.com/contact',
      maxTeamMember: 200,
      maxDatasetSize: undefined
    };

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.advanced]: mockAdvancedPlan,
        [StandardSubLevelEnum.custom]: mockCustomPlan
      }
    };

    const result = getStandardPlanConfig(StandardSubLevelEnum.custom);
    expect(result).toEqual({
      ...mockAdvancedPlan,
      canHideShareBrand: false,
      name: mockCustomPlan.name,
      customFormUrl: mockCustomPlan.customFormUrl,
      maxTeamMember: mockCustomPlan.maxTeamMember
    });
  });

  it('缺少 advanced 配置时不构造 custom 运行时套餐', () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.custom]: { customFormUrl: 'https://example.com/contact' }
      }
    };

    expect(getStandardPlanConfig(StandardSubLevelEnum.custom)).toBeUndefined();
  });

  it('实例套餐配置 不存在时返回 undefined', () => {
    const result = getStandardPlanConfig(StandardSubLevelEnum.basic);
    expect(result).toBeUndefined();
  });

  it('实例套餐配置.standard 不存在时返回 undefined', () => {
    (getTestInstanceConfig().commercial as any).subPlans = {};
    const result = getStandardPlanConfig(StandardSubLevelEnum.basic);
    expect(result).toBeUndefined();
  });

  it('指定的 level 不存在时返回 undefined', () => {
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.free]: {
          price: 0,
          totalPoints: 100,
          maxTeamMember: 1,
          maxAppAmount: 5,
          maxDatasetAmount: 2,
          chatHistoryStoreDuration: 7,
          maxDatasetSize: 10
        }
      }
    };

    const result = getStandardPlanConfig(StandardSubLevelEnum.basic);
    expect(result).toBeUndefined();
  });
});

describe('sortStandPlans', () => {
  const createMockPlan = (
    level: StandardSubLevelEnum,
    id: string = '507f1f77bcf86cd799439011'
  ): TeamSubSchemaType => ({
    _id: id,
    teamId: '507f1f77bcf86cd799439012',
    type: SubTypeEnum.standard,
    startTime: new Date('2024-01-01'),
    expiredTime: new Date('2025-01-01'),
    currentMode: SubModeEnum.month,
    nextMode: SubModeEnum.month,
    currentSubLevel: level,
    nextSubLevel: level,
    totalPoints: 1000,
    surplusPoints: 500,
    currentExtraDatasetSize: 0
  });

  it('按 weight 降序排序：custom(7) > enterprise(6) > advanced(5)', () => {
    const plans = [
      createMockPlan(StandardSubLevelEnum.advanced, 'id1'),
      createMockPlan(StandardSubLevelEnum.custom, 'id2'),
      createMockPlan(StandardSubLevelEnum.enterprise, 'id3')
    ];

    const sorted = sortStandPlans(plans);

    expect(sorted[0].currentSubLevel).toBe(StandardSubLevelEnum.custom); // weight: 7
    expect(sorted[1].currentSubLevel).toBe(StandardSubLevelEnum.enterprise); // weight: 6
    expect(sorted[2].currentSubLevel).toBe(StandardSubLevelEnum.advanced); // weight: 5
  });

  it('按 weight 降序排序：basic(4) > team(3) > experience(2) > free(1)', () => {
    const plans = [
      createMockPlan(StandardSubLevelEnum.free, 'id1'),
      createMockPlan(StandardSubLevelEnum.experience, 'id2'),
      createMockPlan(StandardSubLevelEnum.team, 'id3'),
      createMockPlan(StandardSubLevelEnum.basic, 'id4')
    ];

    const sorted = sortStandPlans(plans);

    expect(sorted[0].currentSubLevel).toBe(StandardSubLevelEnum.basic); // weight: 4
    expect(sorted[1].currentSubLevel).toBe(StandardSubLevelEnum.team); // weight: 3
    expect(sorted[2].currentSubLevel).toBe(StandardSubLevelEnum.experience); // weight: 2
    expect(sorted[3].currentSubLevel).toBe(StandardSubLevelEnum.free); // weight: 1
  });

  it('完整排序：custom > enterprise > advanced > basic > team > experience > free', () => {
    const plans = [
      createMockPlan(StandardSubLevelEnum.free, 'id1'),
      createMockPlan(StandardSubLevelEnum.basic, 'id2'),
      createMockPlan(StandardSubLevelEnum.advanced, 'id3'),
      createMockPlan(StandardSubLevelEnum.custom, 'id4'),
      createMockPlan(StandardSubLevelEnum.experience, 'id5'),
      createMockPlan(StandardSubLevelEnum.team, 'id6'),
      createMockPlan(StandardSubLevelEnum.enterprise, 'id7')
    ];

    const sorted = sortStandPlans(plans);

    expect(sorted[0].currentSubLevel).toBe(StandardSubLevelEnum.custom); // 7
    expect(sorted[1].currentSubLevel).toBe(StandardSubLevelEnum.enterprise); // 6
    expect(sorted[2].currentSubLevel).toBe(StandardSubLevelEnum.advanced); // 5
    expect(sorted[3].currentSubLevel).toBe(StandardSubLevelEnum.basic); // 4
    expect(sorted[4].currentSubLevel).toBe(StandardSubLevelEnum.team); // 3
    expect(sorted[5].currentSubLevel).toBe(StandardSubLevelEnum.experience); // 2
    expect(sorted[6].currentSubLevel).toBe(StandardSubLevelEnum.free); // 1
  });

  it('单个元素数组保持不变', () => {
    const plans = [createMockPlan(StandardSubLevelEnum.basic)];
    const sorted = sortStandPlans(plans);

    expect(sorted).toHaveLength(1);
    expect(sorted[0].currentSubLevel).toBe(StandardSubLevelEnum.basic);
  });

  it('空数组返回空数组', () => {
    const plans: TeamSubSchemaType[] = [];
    const sorted = sortStandPlans(plans);

    expect(sorted).toHaveLength(0);
  });

  it('相同 level 的多个套餐保持相对顺序稳定', () => {
    const plans = [
      createMockPlan(StandardSubLevelEnum.basic, 'id1'),
      createMockPlan(StandardSubLevelEnum.basic, 'id2'),
      createMockPlan(StandardSubLevelEnum.basic, 'id3')
    ];

    const sorted = sortStandPlans(plans);

    expect(sorted).toHaveLength(3);
    expect(sorted[0]._id).toBe('id1');
    expect(sorted[1]._id).toBe('id2');
    expect(sorted[2]._id).toBe('id3');
  });

  it('修改原数组（sort 是 in-place 操作）', () => {
    const plans = [
      createMockPlan(StandardSubLevelEnum.free, 'id1'),
      createMockPlan(StandardSubLevelEnum.advanced, 'id2')
    ];

    const sorted = sortStandPlans(plans);

    expect(sorted).toBe(plans); // 返回的是同一个数组引用
    expect(plans[0].currentSubLevel).toBe(StandardSubLevelEnum.advanced);
    expect(plans[1].currentSubLevel).toBe(StandardSubLevelEnum.free);
  });

  it('混合不同 level 的套餐正确排序', () => {
    const plans = [
      createMockPlan(StandardSubLevelEnum.basic, 'id1'),
      createMockPlan(StandardSubLevelEnum.free, 'id2'),
      createMockPlan(StandardSubLevelEnum.custom, 'id3'),
      createMockPlan(StandardSubLevelEnum.advanced, 'id4')
    ];

    const sorted = sortStandPlans(plans);

    expect(sorted[0]._id).toBe('id3'); // custom
    expect(sorted[1]._id).toBe('id4'); // advanced
    expect(sorted[2]._id).toBe('id1'); // basic
    expect(sorted[3]._id).toBe('id2'); // free
  });
});

describe('buildStandardPlan', () => {
  describe('展示字段始终取自 standardConstants', () => {
    it('name/desc/price 取自 standardConstants', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      expect(result.name).toBe('Basic Plan');
      expect(result.desc).toBe('Basic description');
      expect(result.price).toBe(99);
    });

    it('priceDescription/customFormUrl/customDescriptions 取自 standardConstants', () => {
      const constants: TeamStandardSubPlanItemType = {
        ...baseConstants,
        priceDescription: '联系销售',
        customFormUrl: 'https://example.com/form',
        customDescriptions: ['特性A', '特性B']
      };
      const result = buildStandardPlan(baseStandard, constants);
      expect(result.priceDescription).toBe('联系销售');
      expect(result.customFormUrl).toBe('https://example.com/form');
      expect(result.customDescriptions).toEqual(['特性A', '特性B']);
    });

    it('wecom 取自 standardConstants', () => {
      const constants: TeamStandardSubPlanItemType = {
        ...baseConstants,
        wecom: { price: 9.9, points: 500 }
      };
      const result = buildStandardPlan(baseStandard, constants);
      expect(result.wecom).toEqual({ price: 9.9, points: 500 });
    });

    it('standardConstants 展示字段为 undefined 时结果也为 undefined', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      expect(result.priceDescription).toBeUndefined();
      expect(result.customFormUrl).toBeUndefined();
      expect(result.customDescriptions).toBeUndefined();
      expect(result.wecom).toBeUndefined();
    });
  });

  describe('DB 元数据从 standard spread', () => {
    it('携带 _id/teamId/type/时间/模式等字段', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      expect(result._id).toBe(mockPlanId);
      expect(result.teamId).toBe(mockTeamId);
      expect(result.type).toBe(SubTypeEnum.standard);
      expect(result.startTime).toEqual(new Date('2024-01-01'));
      expect(result.expiredTime).toEqual(new Date('2025-01-01'));
      expect(result.currentMode).toBe(SubModeEnum.month);
      expect(result.nextMode).toBe(SubModeEnum.month);
      expect(result.currentSubLevel).toBe(StandardSubLevelEnum.basic);
      expect(result.nextSubLevel).toBe(StandardSubLevelEnum.basic);
    });

    it('如实透传历史记录中的 null 与缺失 startTime / expiredTime，不伪造日期', () => {
      const nullDatesResult = buildStandardPlan(
        {
          ...baseStandard,
          startTime: null,
          expiredTime: null
        },
        baseConstants
      );
      expect(nullDatesResult.startTime).toBeNull();
      expect(nullDatesResult.expiredTime).toBeNull();

      const { startTime: _s, expiredTime: _e, ...withoutDates } = baseStandard;
      const missingDatesResult = buildStandardPlan(withoutDates, baseConstants);
      expect(missingDatesResult.startTime).toBeUndefined();
      expect(missingDatesResult.expiredTime).toBeUndefined();
    });

    it('totalPoints/surplusPoints/currentExtraDatasetSize 来自 standard', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      // standard.totalPoints=1000，standardConstants.totalPoints=2000，应取 standard
      expect(result.totalPoints).toBe(1000);
      expect(result.surplusPoints).toBe(500);
      expect(result.currentExtraDatasetSize).toBe(0);
    });

    it('将旧套餐缺失的续订字段归一化为完整的新格式', () => {
      const result = buildStandardPlan(
        {
          ...baseStandard,
          currentMode: undefined,
          nextMode: undefined,
          nextSubLevel: undefined,
          currentExtraDatasetSize: undefined
        },
        baseConstants
      );

      expect(result.currentMode).toBe(SubModeEnum.month);
      expect(result.nextMode).toBe(SubModeEnum.month);
      expect(result.nextSubLevel).toBe(StandardSubLevelEnum.basic);
      expect(result.currentExtraDatasetSize).toBe(0);
    });

    it('保留实际计费产生的小数剩余积分', () => {
      const result = buildStandardPlan({ ...baseStandard, surplusPoints: 499.5 }, baseConstants);

      expect(result.surplusPoints).toBe(499.5);
    });

    it('将历史套餐中的无限积分归一化为 null', () => {
      const result = buildStandardPlan(
        {
          ...baseStandard,
          totalPoints: Infinity,
          surplusPoints: Infinity
        },
        baseConstants
      );

      expect(result.totalPoints).toBeNull();
      expect(result.surplusPoints).toBeNull();
    });

    it('annualBonusPoints 来自 standard', () => {
      const standard: TeamSubSchemaType = { ...baseStandard, annualBonusPoints: 200 };
      const result = buildStandardPlan(standard, baseConstants);
      expect(result.annualBonusPoints).toBe(200);
    });
  });

  describe('限制字段：DB override 优先', () => {
    it('standard.maxTeamMember 有值时取 standard 的值', () => {
      const standard: TeamSubSchemaType = { ...baseStandard, maxTeamMember: 5 };
      const result = buildStandardPlan(standard, baseConstants);
      expect(result.maxTeamMember).toBe(5);
    });

    it('standard.maxTeamMember 为 undefined 时回退到 standardConstants', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      expect(result.maxTeamMember).toBe(10);
    });

    it('standard.requestsPerMinute 有值时取 standard 的值', () => {
      const standard: TeamSubSchemaType = { ...baseStandard, requestsPerMinute: 60 };
      const constants: TeamStandardSubPlanItemType = { ...baseConstants, requestsPerMinute: 30 };
      const result = buildStandardPlan(standard, constants);
      expect(result.requestsPerMinute).toBe(60);
    });

    it('standard.requestsPerMinute 为 undefined 时回退到 standardConstants', () => {
      const constants: TeamStandardSubPlanItemType = { ...baseConstants, requestsPerMinute: 30 };
      const result = buildStandardPlan(baseStandard, constants);
      expect(result.requestsPerMinute).toBe(30);
    });

    it('standard.chatHistoryStoreDuration 有值时取 standard 的值', () => {
      const standard: TeamSubSchemaType = { ...baseStandard, chatHistoryStoreDuration: 90 };
      const result = buildStandardPlan(standard, baseConstants);
      expect(result.chatHistoryStoreDuration).toBe(90);
    });

    it('standard.chatHistoryStoreDuration 为 undefined 时回退到 standardConstants', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      expect(result.chatHistoryStoreDuration).toBe(30);
    });

    it('standard.maxDatasetSize 有值时取 standard 的值', () => {
      const standard: TeamSubSchemaType = { ...baseStandard, maxDatasetSize: 200 };
      const result = buildStandardPlan(standard, baseConstants);
      expect(result.maxDatasetSize).toBe(200);
    });

    it('standard.maxDatasetSize 为 undefined 时回退到 standardConstants', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      expect(result.maxDatasetSize).toBe(100);
    });

    it('所有可选限制字段 DB override 行为一致', () => {
      const standard: TeamSubSchemaType = {
        ...baseStandard,
        websiteSyncPerDataset: 100,
        appRegistrationCount: 5,
        auditLogStoreDuration: 180,
        ticketResponseTime: 4,
        customDomain: 3,
        maxUploadFileSize: 512,
        maxUploadFileCount: 20
      };
      const constants: TeamStandardSubPlanItemType = {
        ...baseConstants,
        websiteSyncPerDataset: 50,
        appRegistrationCount: 2,
        auditLogStoreDuration: 90,
        ticketResponseTime: 8,
        customDomain: 1,
        maxUploadFileSize: 256,
        maxUploadFileCount: 10
      };
      const result = buildStandardPlan(standard, constants);
      expect(result.websiteSyncPerDataset).toBe(100);
      expect(result.appRegistrationCount).toBe(5);
      expect(result.auditLogStoreDuration).toBe(180);
      expect(result.ticketResponseTime).toBe(4);
      expect(result.customDomain).toBe(3);
      expect(result.maxUploadFileSize).toBe(512);
      expect(result.maxUploadFileCount).toBe(20);
    });

    it('可选限制字段全部 undefined 时回退到 standardConstants', () => {
      const constants: TeamStandardSubPlanItemType = {
        ...baseConstants,
        websiteSyncPerDataset: 50,
        appRegistrationCount: 2,
        auditLogStoreDuration: 90,
        ticketResponseTime: 8,
        customDomain: 1,
        maxUploadFileSize: 256,
        maxUploadFileCount: 10
      };
      const result = buildStandardPlan(baseStandard, constants);
      expect(result.websiteSyncPerDataset).toBe(50);
      expect(result.appRegistrationCount).toBe(2);
      expect(result.auditLogStoreDuration).toBe(90);
      expect(result.ticketResponseTime).toBe(8);
      expect(result.customDomain).toBe(1);
      expect(result.maxUploadFileSize).toBe(256);
      expect(result.maxUploadFileCount).toBe(10);
    });
  });

  describe('字段名映射：maxApp → maxAppAmount，maxDataset → maxDatasetAmount', () => {
    it('零值团队上传限制继承套餐，零值套餐上传限制继承系统', () => {
      const originalConfig = global.systemInstanceConfig;
      try {
        global.systemInstanceConfig = createDefaultInstanceConfig();
        const standard = { ...baseStandard, maxUploadFileSize: 0, maxUploadFileCount: 0 };
        expect(
          buildStandardPlan(standard, {
            ...baseConstants,
            maxUploadFileSize: 50,
            maxUploadFileCount: 10
          })
        ).toMatchObject({ maxUploadFileSize: 50, maxUploadFileCount: 10 });
        expect(
          buildStandardPlan(standard, {
            ...baseConstants,
            maxUploadFileSize: 0,
            maxUploadFileCount: 0
          })
        ).toMatchObject({ maxUploadFileSize: 1000, maxUploadFileCount: 1000 });
      } finally {
        global.systemInstanceConfig = originalConfig;
      }
    });

    it('standard.maxApp 映射到结果的 maxAppAmount', () => {
      const standard: TeamSubSchemaType = { ...baseStandard, maxApp: 100 };
      const result = buildStandardPlan(standard, baseConstants);
      expect(result.maxAppAmount).toBe(100);
    });

    it('standard.maxApp 为 undefined 时 maxAppAmount 回退到 standardConstants.maxAppAmount', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      expect(result.maxAppAmount).toBe(50);
    });

    it('standard.maxDataset 映射到结果的 maxDatasetAmount', () => {
      const standard: TeamSubSchemaType = { ...baseStandard, maxDataset: 30 };
      const result = buildStandardPlan(standard, baseConstants);
      expect(result.maxDatasetAmount).toBe(30);
    });

    it('standard.maxDataset 为 undefined 时 maxDatasetAmount 回退到 standardConstants.maxDatasetAmount', () => {
      const result = buildStandardPlan(baseStandard, baseConstants);
      expect(result.maxDatasetAmount).toBe(20);
    });

    it('standard.maxApp 和 standard.maxDataset 同时有值', () => {
      const standard: TeamSubSchemaType = { ...baseStandard, maxApp: 88, maxDataset: 44 };
      const result = buildStandardPlan(standard, baseConstants);
      expect(result.maxAppAmount).toBe(88);
      expect(result.maxDatasetAmount).toBe(44);
    });
  });
});

describe('initTeamFreePlan', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  it('创建新的免费套餐（不存在时）', async () => {
    const teamId = mockTeamId;
    const mockCreatedPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.free,
      startTime: new Date('2024-01-01'),
      expiredTime: new Date('2024-02-01')
    };
    const findMock = vi
      .fn<TeamSubscriptionRepository['findByTeamAndStandardLevel']>()
      .mockResolvedValue(null);
    const createMock = vi
      .fn<TeamSubscriptionRepository['create']>()
      .mockResolvedValue(mockCreatedPlan);
    teamSubRepoOverrides.findByTeamAndStandardLevel = findMock;
    teamSubRepoOverrides.create = createMock;

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.free]: {
          totalPoints: 100
        }
      }
    };

    const result = await initTeamFreePlan({ teamId });

    expect(findMock).toHaveBeenCalled();
    expect(createMock).toHaveBeenCalled();
    expect(result).toEqual([mockCreatedPlan]);
  });

  it('重置已存在的免费套餐', async () => {
    const teamId = mockTeamId;
    const mockExistingPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.free,
      nextSubLevel: StandardSubLevelEnum.free,
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      startTime: new Date('2024-01-01'),
      expiredTime: new Date('2024-12-01'),
      totalPoints: 100,
      surplusPoints: -50,
      currentExtraDatasetSize: 0
    };

    teamSubRepoOverrides.findByTeamAndStandardLevel = vi
      .fn<TeamSubscriptionRepository['findByTeamAndStandardLevel']>()
      .mockResolvedValue(mockExistingPlan);
    const updateMock = vi.fn<TeamSubscriptionRepository['updateById']>().mockResolvedValue(true);
    teamSubRepoOverrides.updateById = updateMock;

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.free]: {
          totalPoints: 100
        }
      }
    };

    await initTeamFreePlan({ teamId });

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: mockPlanId,
        data: expect.objectContaining({
          surplusPoints: 100 // 新周期不追扣上期超额积分
        })
      })
    );
  });

  it('returns existing plan without overwriting points when createOnlyIfMissing is true', async () => {
    const teamId = mockTeamId;
    const existingPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.free,
      totalPoints: 500,
      surplusPoints: 470
    };
    const updateMock = vi.fn<TeamSubscriptionRepository['updateById']>();
    teamSubRepoOverrides.findByTeamAndStandardLevel = vi
      .fn<TeamSubscriptionRepository['findByTeamAndStandardLevel']>()
      .mockResolvedValue(existingPlan);
    teamSubRepoOverrides.updateById = updateMock;

    const result = await initTeamFreePlan({ teamId, createOnlyIfMissing: true });
    expect(result).toBe(existingPlan);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('uses conditional resetExpiredFreePlanById with expectedExpiredTime and grantPoints', async () => {
    const teamId = mockTeamId;
    const expiredTime = new Date('2026-10-01T00:00:00.000Z');
    const existingPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.free,
      expiredTime,
      totalPoints: 500,
      surplusPoints: -750
    };
    const resetMock = vi
      .fn<NonNullable<TeamSubscriptionRepository['resetExpiredFreePlanById']>>()
      .mockResolvedValue(false);
    const updateMock = vi.fn<TeamSubscriptionRepository['updateById']>();
    teamSubRepoOverrides.findByTeamAndStandardLevel = vi
      .fn<TeamSubscriptionRepository['findByTeamAndStandardLevel']>()
      .mockResolvedValue(existingPlan);
    teamSubRepoOverrides.resetExpiredFreePlanById = resetMock;
    teamSubRepoOverrides.updateById = updateMock;

    const result = await initTeamFreePlan({
      teamId,
      expectedExpiredTime: expiredTime
    });
    expect(resetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: existingPlan._id,
        expectedExpiredTime: expiredTime,
        grantPoints: 100
      })
    );
    expect(updateMock).not.toHaveBeenCalled();
    expect(result).toBe(existingPlan);
  });

  it('preserves concurrent overdraft deduction when resetting missing-surplusPoints plan via getTeamPlanStatus', async () => {
    const teamId = mockTeamId;
    const oldExpired = new Date('2020-01-01T00:00:00.000Z');
    const nextExpired = new Date('2099-01-01T00:00:00.000Z');
    let storedPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.free,
      expiredTime: oldExpired,
      totalPoints: 100
    };
    let deducted = false;
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockImplementation(async () => [storedPlan]);
    teamSubRepoOverrides.findByTeamAndStandardLevel = vi
      .fn<TeamSubscriptionRepository['findByTeamAndStandardLevel']>()
      .mockImplementation(async () => storedPlan);
    teamSubRepoOverrides.resetExpiredFreePlanById = vi
      .fn<NonNullable<TeamSubscriptionRepository['resetExpiredFreePlanById']>>()
      .mockImplementation(async ({ expectedExpiredTime, grantPoints }) => {
        if (!deducted) {
          deducted = true;
          // 模拟重置写入前并发发生透支扣费 -30
          storedPlan = { ...storedPlan, surplusPoints: -30 };
        }
        if (storedPlan.expiredTime?.getTime() !== expectedExpiredTime.getTime()) {
          return false;
        }
        const current = storedPlan.surplusPoints ?? 0;
        storedPlan = {
          ...storedPlan,
          expiredTime: nextExpired,
          totalPoints: grantPoints,
          surplusPoints: current < 0 ? current + grantPoints : grantPoints
        };
        return true;
      });
    getTestInstanceConfig().commercial.subPlans = {
      standard: {
        [StandardSubLevelEnum.free]: {
          price: 0,
          totalPoints: 500,
          maxTeamMember: 1,
          maxAppAmount: 5,
          maxDatasetAmount: 1,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };

    const status = await getTeamPlanStatus({ teamId });
    expect(status.totalPoints).toBe(500);
    expect(status.usedPoints).toBe(30);
    expect(storedPlan.surplusPoints).toBe(470);
  });

  it('creates free plan only once under concurrent getTeamPlanStatus race and preserves deductions', async () => {
    const teamId = mockTeamId;
    const futureExpired = new Date('2099-01-01T00:00:00.000Z');
    let storedPlans: TeamSubscriptionDTO[] = [];
    const createMock = vi.fn<TeamSubscriptionRepository['create']>();
    const updateMock = vi.fn<TeamSubscriptionRepository['updateById']>();
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockImplementation(async () => storedPlans);
    teamSubRepoOverrides.findByTeamAndStandardLevel = vi
      .fn<TeamSubscriptionRepository['findByTeamAndStandardLevel']>()
      .mockImplementation(async () => {
        // 模拟 A 查空后 B 已创建并扣费至 470
        if (storedPlans.length === 0) {
          storedPlans = [
            {
              _id: mockPlanId,
              teamId,
              type: SubTypeEnum.standard,
              currentSubLevel: StandardSubLevelEnum.free,
              expiredTime: futureExpired,
              totalPoints: 500,
              surplusPoints: 470
            }
          ];
        }
        return storedPlans[0] ?? null;
      });
    teamSubRepoOverrides.create = createMock;
    teamSubRepoOverrides.updateById = updateMock;
    getTestInstanceConfig().commercial.subPlans = {
      standard: {
        [StandardSubLevelEnum.free]: {
          price: 0,
          totalPoints: 500,
          maxTeamMember: 1,
          maxAppAmount: 5,
          maxDatasetAmount: 1,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };

    const status = await getTeamPlanStatus({ teamId });
    expect(status.totalPoints).toBe(500);
    expect(status.usedPoints).toBe(30);
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('throws instead of recursing unboundedly when expired free plan makes no progress after retry', async () => {
    const teamId = mockTeamId;
    const oldExpired = new Date('2020-01-01T00:00:00.000Z');
    const stuckPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.free,
      expiredTime: oldExpired,
      totalPoints: 500,
      surplusPoints: 50
    };
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([stuckPlan]);
    teamSubRepoOverrides.findByTeamAndStandardLevel = vi
      .fn<TeamSubscriptionRepository['findByTeamAndStandardLevel']>()
      .mockResolvedValue(stuckPlan);
    teamSubRepoOverrides.resetExpiredFreePlanById = vi
      .fn<NonNullable<TeamSubscriptionRepository['resetExpiredFreePlanById']>>()
      .mockResolvedValue(false);

    await expect(getTeamPlanStatus({ teamId })).rejects.toThrow(
      /Failed to reset expired free standard plan/
    );
  });
});

describe('getTeamStandPlan', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  it.each([
    [true, false, false],
    [false, true, true],
    [true, undefined, true],
    [false, undefined, false]
  ])(
    'returns team override %s/%s consistently in both status queries',
    async (configured, override, expected) => {
      const plan: TeamSubscriptionDTO = {
        ...baseStandard,
        expiredTime: new Date('2099-01-01'),
        ...(override !== undefined ? { canHideShareBrandOverride: override } : {})
      };
      teamSubRepoOverrides.listByTeam = vi
        .fn<TeamSubscriptionRepository['listByTeam']>()
        .mockResolvedValue([plan]);
      getTestInstanceConfig().commercial.subPlans = {
        standard: { basic: { ...baseConstants, canHideShareBrand: configured } }
      };
      const compact = await getTeamStandPlan({ teamId: mockTeamId });
      const full = await getTeamPlanStatus({ teamId: mockTeamId });
      expect(compact.standard?.canHideShareBrand).toBe(expected);
      expect(full.standard?.canHideShareBrand).toBe(expected);
    }
  );

  it.each([
    { advancedExpired: true, basicEntitled: true, advancedEntitled: false, expected: true },
    { advancedExpired: true, basicEntitled: false, advancedEntitled: true, expected: false },
    { advancedExpired: false, basicEntitled: true, advancedEntitled: false, expected: false },
    { advancedExpired: false, basicEntitled: false, advancedEntitled: true, expected: true }
  ])(
    'uses the same branding entitlement as the full status query: %j',
    async ({ advancedExpired, basicEntitled, advancedEntitled, expected }) => {
      const plans: TeamSubscriptionDTO[] = [
        {
          ...baseStandard,
          currentSubLevel: StandardSubLevelEnum.advanced,
          expiredTime: new Date(advancedExpired ? '2000-01-01' : '2099-01-01')
        },
        { ...baseStandard, expiredTime: new Date('2099-01-01') }
      ];
      teamSubRepoOverrides.listByTeam = vi
        .fn<TeamSubscriptionRepository['listByTeam']>()
        .mockImplementation(async () => [...plans]);
      getTestInstanceConfig().commercial.subPlans = {
        standard: {
          basic: { ...baseConstants, canHideShareBrand: basicEntitled },
          advanced: { ...baseConstants, canHideShareBrand: advancedEntitled }
        }
      };
      const compact = await getTeamStandPlan({ teamId: mockTeamId });
      const full = await getTeamPlanStatus({ teamId: mockTeamId });
      expect(compact.standard?.canHideShareBrand).toBe(expected);
      expect(full.standard?.canHideShareBrand).toBe(expected);
    }
  );

  it('未开启标准套餐配置且没有套餐记录时返回 undefined', async () => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([]);

    const result = await getTeamStandPlan({ teamId: mockTeamId });

    expect(result[SubTypeEnum.standard]).toBeUndefined();
  });

  it('返回团队标准套餐', async () => {
    const teamId = mockTeamId;
    const mockPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.basic,
      totalPoints: 2000,
      surplusPoints: 1500,
      startTime: new Date('2024-01-01'),
      expiredTime: new Date('2025-01-01'),
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      nextSubLevel: StandardSubLevelEnum.basic,
      currentExtraDatasetSize: 0
    };

    const listMock = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([mockPlan]);
    teamSubRepoOverrides.listByTeam = listMock;

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          name: 'Basic Plan',
          price: 99,
          totalPoints: 2000,
          maxTeamMember: 10,
          maxAppAmount: 50,
          maxDatasetAmount: 20,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };

    const result = await getTeamStandPlan({ teamId });

    expect(listMock).toHaveBeenCalled();
    expect(result[SubTypeEnum.standard]).toBeDefined();
    expect(result[SubTypeEnum.standard]?.name).toBe('Basic Plan');
  });

  it('未传读偏好时默认启用 useReadReplica: true 查询标准套餐', async () => {
    const listMock = vi.fn<TeamSubscriptionRepository['listByTeam']>().mockResolvedValue([]);
    teamSubRepoOverrides.listByTeam = listMock;

    await getTeamStandPlan({ teamId: mockTeamId });

    expect(listMock).toHaveBeenCalledWith({
      teamId: mockTeamId,
      type: SubTypeEnum.standard,
      useReadReplica: true
    });
  });

  it.each(['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest'] as const)(
    '原样透传 getTeamStandPlan 的 readPreference=%s 到仓储',
    async (inputReadPreference) => {
      const listMock = vi.fn<TeamSubscriptionRepository['listByTeam']>().mockResolvedValue([]);
      teamSubRepoOverrides.listByTeam = listMock;

      await getTeamStandPlan({
        teamId: mockTeamId,
        readPreference: inputReadPreference
      });

      expect(listMock).toHaveBeenCalledWith({
        teamId: mockTeamId,
        type: SubTypeEnum.standard,
        readPreference: inputReadPreference
      });
    }
  );

  it('开启标准套餐配置但没有套餐记录时返回 undefined', async () => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([]);

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.free]: {
          name: 'Free Plan',
          price: 0,
          totalPoints: 100,
          maxTeamMember: 1,
          maxAppAmount: 3,
          maxDatasetAmount: 1,
          maxDatasetSize: 10,
          chatHistoryStoreDuration: 7,
          enableSandbox: true
        }
      }
    };

    const result = await getTeamStandPlan({ teamId: mockTeamId });

    expect(result[SubTypeEnum.standard]).toBeUndefined();
  });

  it.each([
    [StandardSubLevelEnum.experience, 'Experience Plan', 5],
    [StandardSubLevelEnum.team, 'Team Plan', 20],
    [StandardSubLevelEnum.enterprise, 'Enterprise Plan', 100]
  ])('未过期旧套餐 %s 使用自身配置，不映射套餐等级', async (level, name, maxTeamMember) => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([
        {
          ...baseStandard,
          currentSubLevel: level,
          nextSubLevel: level,
          expiredTime: new Date('2099-01-01')
        }
      ]);

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          ...baseConstants,
          name: 'Basic Plan',
          maxTeamMember: 1
        },
        [StandardSubLevelEnum.advanced]: {
          ...baseConstants,
          name: 'Advanced Plan',
          maxTeamMember: 2
        },
        [level]: {
          ...baseConstants,
          name,
          maxTeamMember
        }
      }
    };

    const result = await getTeamStandPlan({ teamId: mockTeamId });

    expect(result.standard).toMatchObject({
      currentSubLevel: level,
      nextSubLevel: level,
      name,
      maxTeamMember
    });
  });
});

describe('getTeamPlanStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  it('未启用套餐限制时统一返回 null 而不是 Infinity', async () => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([
        {
          ...baseStandard,
          expiredTime: new Date('2099-01-01'),
          currentSubLevel: StandardSubLevelEnum.basic
        }
      ]);

    const result = await getTeamPlanStatus({ teamId: mockTeamId });

    expect(result.totalPoints).toBeNull();
    expect(result.usedPoints).toBeNull();
    expect(result.datasetMaxSize).toBeNull();
  });

  it('将历史套餐中的无限计算结果统一归一化为 null', async () => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([
        {
          ...baseStandard,
          expiredTime: new Date('2099-01-01'),
          totalPoints: Infinity,
          surplusPoints: Infinity,
          maxDatasetSize: Infinity
        }
      ]);
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: baseConstants
      }
    };

    const result = await getTeamPlanStatus({ teamId: mockTeamId });

    expect(result.totalPoints).toBeNull();
    expect(result.usedPoints).toBeNull();
    expect(result.datasetMaxSize).toBeNull();
    expect(result.standard?.totalPoints).toBeNull();
    expect(result.standard?.surplusPoints).toBeNull();
  });

  it('返回团队套餐状态（包含标准套餐）', async () => {
    const teamId = mockTeamId;
    const mockStandardPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.basic,
      totalPoints: 2000,
      surplusPoints: 1500,
      startTime: new Date('2024-01-01'),
      expiredTime: new Date('2099-01-01'),
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      nextSubLevel: StandardSubLevelEnum.basic,
      currentExtraDatasetSize: 0,
      maxDatasetSize: 100
    };

    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([mockStandardPlan]);

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          name: 'Basic Plan',
          price: 99,
          totalPoints: 2000,
          maxTeamMember: 10,
          maxAppAmount: 50,
          maxDatasetAmount: 20,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };

    const result = await getTeamPlanStatus({ teamId });

    expect(result.totalPoints).toBe(2000);
    expect(result.usedPoints).toBe(500); // 2000 - 1500
    expect(result.datasetMaxSize).toBe(100);
    expect(result[SubTypeEnum.standard]).toBeDefined();
  });

  it('does not wait for a finite point cache refresh', async () => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([{ ...baseStandard, expiredTime: new Date('2099-01-01') }]);
    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: baseConstants
      }
    };
    const setPairSpy = vi
      .spyOn(redisCacheAdapter, 'setPair')
      .mockReturnValueOnce(new Promise<void>(() => {}));
    const timeout = Symbol('timeout');

    const result = await Promise.race([
      getTeamPlanStatus({ teamId: mockTeamId }),
      new Promise<typeof timeout>((resolve) => setTimeout(() => resolve(timeout), 100))
    ]);

    expect(result).not.toBe(timeout);
    expect(setPairSpy).toHaveBeenCalledOnce();
    setPairSpy.mockRestore();
  });

  it('does not wait for an unlimited point cache cleanup', async () => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([{ ...baseStandard, expiredTime: new Date('2099-01-01') }]);
    const deleteManySpy = vi
      .spyOn(redisCacheAdapter, 'deleteMany')
      .mockReturnValueOnce(new Promise<void>(() => {}));
    const timeout = Symbol('timeout');

    const result = await Promise.race([
      getTeamPlanStatus({ teamId: mockTeamId }),
      new Promise<typeof timeout>((resolve) => setTimeout(() => resolve(timeout), 100))
    ]);

    expect(result).not.toBe(timeout);
    expect(deleteManySpy).toHaveBeenCalledOnce();
    deleteManySpy.mockRestore();
  });

  it.each([
    [StandardSubLevelEnum.experience, 60],
    [StandardSubLevelEnum.team, 600],
    [StandardSubLevelEnum.enterprise, 6000]
  ])('未过期旧套餐 %s 的额度使用自身配置', async (level, maxDatasetSize) => {
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([
        {
          ...baseStandard,
          currentSubLevel: level,
          nextSubLevel: level,
          expiredTime: new Date('2099-01-01')
        }
      ]);

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          ...baseConstants,
          maxDatasetSize: 1
        },
        [StandardSubLevelEnum.advanced]: {
          ...baseConstants,
          maxDatasetSize: 2
        },
        [level]: {
          ...baseConstants,
          maxDatasetSize
        }
      }
    };

    const result = await getTeamPlanStatus({ teamId: mockTeamId });

    expect(result.standard?.currentSubLevel).toBe(level);
    expect(result.standard?.maxDatasetSize).toBe(maxDatasetSize);
    expect(result.datasetMaxSize).toBe(maxDatasetSize);
  });

  it.each([
    [StandardSubLevelEnum.basic, 1000],
    [StandardSubLevelEnum.advanced, 3000],
    [StandardSubLevelEnum.custom, 5000]
  ] as const)('未过期的 %s 即使用尽也按 %i 分提醒', async (level, threshold) => {
    const active = {
      ...baseStandard,
      currentSubLevel: level,
      surplusPoints: -200,
      expiredTime: new Date('2099-01-01')
    };
    const expired = {
      ...baseStandard,
      currentSubLevel: StandardSubLevelEnum.custom,
      expiredTime: new Date(0)
    };
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([expired, active]);
    getTestInstanceConfig().commercial.subPlans = {
      standard: { advanced: baseConstants, [level]: baseConstants }
    };
    expect(await getTeamPlanStatus({ teamId: mockTeamId })).toMatchObject({
      remainingPoints: 0,
      pointSources: [],
      defaultPointThreshold: threshold
    });
  });
  it('付费主套餐过期清理前，积分按生效套餐，模型 QPM 和其他权益保留原有选择', async () => {
    const now = Date.now();
    const plans = [
      { ...baseStandard, expiredTime: new Date(now - 1000), surplusPoints: 500 },
      {
        ...baseStandard,
        _id: 'free',
        currentSubLevel: StandardSubLevelEnum.free,
        expiredTime: new Date(now + 86400_000),
        surplusPoints: 50
      }
    ];
    const standardPlans = {
      basic: { ...baseConstants, teamModelRequestsPerMinute: 100 },
      free: { ...baseConstants, teamModelRequestsPerMinute: 0, maxDatasetSize: 10 }
    };
    getTestInstanceConfig().commercial.subPlans = { standard: standardPlans };
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue(plans);
    const expected = resolveTeamModelQPMLimitFromPlans({ plans, standardPlans, now });
    expect(expected).toBe(100);
    expect(await teamQPM.getTeamModelQPMLimit(mockTeamId)).toBe(expected);
    expect(await getTeamPlanStatus({ teamId: mockTeamId })).toMatchObject({
      remainingPoints: 50,
      datasetMaxSize: baseConstants.maxDatasetSize
    });
  });

  it('20 个各余 0.1 的来源合计恰好 2 分，不越过预警阈值', async () => {
    const active = {
      ...baseStandard,
      expiredTime: new Date(Date.now() + 86400000),
      surplusPoints: 0.1,
      totalPoints: 0.1
    };
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([
        active,
        ...Array.from({ length: 19 }, (_, i) => ({
          ...active,
          _id: String(i),
          type: SubTypeEnum.extraPoints
        }))
      ]);
    getTestInstanceConfig().commercial.subPlans = { standard: { basic: baseConstants } };
    expect(await getTeamPlanStatus({ teamId: mockTeamId })).toMatchObject({
      remainingPoints: 2,
      totalPoints: 2,
      usedPoints: 0
    });
  });

  it('只累计生效的正余量，按到期时间混排，超扣不占用其他来源', async () => {
    const active = {
      ...baseStandard,
      expiredTime: new Date('2099-01-01'),
      totalPoints: 3000,
      surplusPoints: 3000
    };
    const pack = {
      ...active,
      type: SubTypeEnum.extraPoints,
      totalPoints: 1000,
      surplusPoints: -200,
      _id: 'over'
    };
    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([
        active,
        pack,
        { ...pack, _id: 'old', expiredTime: new Date(1), surplusPoints: 150 },
        { ...pack, _id: 'later', startTime: new Date('2098-01-01'), surplusPoints: 200 },
        { ...pack, _id: 'first', expiredTime: new Date('2097-01-01'), surplusPoints: 25.5 }
      ]);
    getTestInstanceConfig().commercial.subPlans = { standard: { basic: baseConstants } };
    const result = await getTeamPlanStatus({ teamId: mockTeamId });
    expect(result.remainingPoints).toBe(3025.5);
    expect(result.pointSources?.map((p) => p.id)).toEqual(['first', active._id]);
    expect(result.defaultPointThreshold).toBe(1000);
  });

  it.each([SubTypeEnum.extraPoints, SubTypeEnum.extraDatasetSize])(
    '仅有已用完的 %s 在过期前仍默认 200，过期后不提醒',
    async (type) => {
      const free = {
        ...baseStandard,
        currentSubLevel: StandardSubLevelEnum.free,
        expiredTime: new Date('2099-01-01'),
        surplusPoints: -5
      };
      const pack = { ...free, _id: 'extra', type, surplusPoints: 0 };
      teamSubRepoOverrides.listByTeam = vi
        .fn<TeamSubscriptionRepository['listByTeam']>()
        .mockResolvedValueOnce([free, pack])
        .mockResolvedValueOnce([free, { ...pack, expiredTime: new Date(1) }]);
      getTestInstanceConfig().commercial.subPlans = { standard: { free: baseConstants } };
      expect(await getTeamPlanStatus({ teamId: mockTeamId })).toMatchObject({
        defaultPointThreshold: 200,
        remainingPoints: 0,
        pointSources: []
      });
      expect(
        (await getTeamPlanStatus({ teamId: mockTeamId })).defaultPointThreshold
      ).toBeUndefined();
    }
  );

  it('包含额外积分套餐', async () => {
    const teamId = mockTeamId;
    const mockStandardPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.basic,
      totalPoints: 2000,
      surplusPoints: 1500,
      startTime: new Date('2024-01-01'),
      expiredTime: new Date('2099-01-01'),
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      nextSubLevel: StandardSubLevelEnum.basic,
      currentExtraDatasetSize: 0
    };

    const mockExtraPointsPlan: TeamSubscriptionDTO = {
      _id: '507f1f77bcf86cd799439013',
      teamId,
      type: SubTypeEnum.extraPoints,
      totalPoints: 5000,
      surplusPoints: 3000,
      startTime: new Date('2024-01-01'),
      expiredTime: new Date('2099-01-01')
    };

    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([mockStandardPlan, mockExtraPointsPlan]);

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          name: 'Basic Plan',
          price: 99,
          totalPoints: 2000,
          maxTeamMember: 10,
          maxAppAmount: 50,
          maxDatasetAmount: 20,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };

    const result = await getTeamPlanStatus({ teamId });

    expect(result.totalPoints).toBe(7000); // 2000 + 5000
    expect(result.usedPoints).toBe(2500); // 7000 - (1500 + 3000)
  });

  it('包含 expiredTime 为 null 或缺失的额外积分套餐时不漏算余额', async () => {
    const teamId = mockTeamId;
    const mockFreePlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.free,
      totalPoints: 10,
      surplusPoints: 10,
      startTime: new Date('2026-01-01'),
      expiredTime: new Date('2099-01-01'),
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      nextSubLevel: StandardSubLevelEnum.free,
      currentExtraDatasetSize: 0
    };
    const mockNullExpiredExtraPoints: TeamSubscriptionDTO = {
      _id: '507f1f77bcf86cd799439014',
      teamId,
      type: SubTypeEnum.extraPoints,
      totalPoints: 100,
      surplusPoints: 100,
      startTime: new Date('2026-01-01'),
      expiredTime: null
    };

    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([mockFreePlan, mockNullExpiredExtraPoints]);

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.free]: {
          name: 'Free Plan',
          price: 0,
          totalPoints: 10,
          maxTeamMember: 5,
          maxAppAmount: 10,
          maxDatasetAmount: 10,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };

    const result = await getTeamPlanStatus({ teamId });

    expect(result.totalPoints).toBe(110);
    expect(result.usedPoints).toBe(0);
  });

  it('包含额外数据集大小套餐', async () => {
    const teamId = mockTeamId;
    const mockStandardPlan: TeamSubscriptionDTO = {
      _id: mockPlanId,
      teamId,
      type: SubTypeEnum.standard,
      currentSubLevel: StandardSubLevelEnum.basic,
      totalPoints: 2000,
      surplusPoints: 1500,
      startTime: new Date('2024-01-01'),
      expiredTime: new Date('2099-01-01'),
      currentMode: SubModeEnum.month,
      nextMode: SubModeEnum.month,
      nextSubLevel: StandardSubLevelEnum.basic,
      currentExtraDatasetSize: 0,
      maxDatasetSize: 100
    };

    const mockExtraDatasetPlan: TeamSubscriptionDTO = {
      _id: '507f1f77bcf86cd799439013',
      teamId,
      type: SubTypeEnum.extraDatasetSize,
      currentExtraDatasetSize: 200,
      totalPoints: 0,
      surplusPoints: 0,
      startTime: new Date('2024-01-01'),
      expiredTime: new Date('2099-01-01')
    };

    teamSubRepoOverrides.listByTeam = vi
      .fn<TeamSubscriptionRepository['listByTeam']>()
      .mockResolvedValue([mockStandardPlan, mockExtraDatasetPlan]);

    (getTestInstanceConfig().commercial as any).subPlans = {
      standard: {
        [StandardSubLevelEnum.basic]: {
          name: 'Basic Plan',
          price: 99,
          totalPoints: 2000,
          maxTeamMember: 10,
          maxAppAmount: 50,
          maxDatasetAmount: 20,
          maxDatasetSize: 100,
          chatHistoryStoreDuration: 30
        }
      }
    };

    const result = await getTeamPlanStatus({ teamId });

    expect(result.datasetMaxSize).toBe(300); // 100 + 200
  });
});

describe('teamPoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getTeamPoints', () => {
    it('从缓存获取积分信息', async () => {
      const teamId = mockTeamId;

      // 全局 mock 会自动处理 Redis 调用
      const result = await teamPoint.getTeamPoints({ teamId });

      expect(result).toHaveProperty('totalPoints');
      expect(result).toHaveProperty('surplusPoints');
      expect(result).toHaveProperty('usedPoints');
    });
  });

  describe('updateTeamPointsCache', () => {
    it('更新团队积分缓存', async () => {
      const teamId = mockTeamId;
      const totalPoints = 2000;
      const surplusPoints = 1500;

      // 全局 mock 会自动处理 Redis 调用
      await expect(
        teamPoint.updateTeamPointsCache({ teamId, totalPoints, surplusPoints })
      ).resolves.not.toThrow();
    });
  });

  describe('clearTeamPointsCache', () => {
    it('清除团队积分缓存', async () => {
      const teamId = mockTeamId;

      // 全局 mock 会自动处理 Redis 调用
      await expect(teamPoint.clearTeamPointsCache(teamId)).resolves.not.toThrow();
    });
  });
});

describe('teamQPM', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().commercial.subPlans = undefined;
  });

  describe('getTeamQPMLimit', () => {
    it('获取团队 QPM 限制', async () => {
      const teamId = mockTeamId;

      // 全局 mock 会自动处理 Redis 和数据库调用
      const result = await teamQPM.getTeamQPMLimit(teamId);

      expect(typeof result === 'number' || result === null).toBe(true);
    });
  });

  describe('setCachedTeamQPMLimit', () => {
    it('设置团队 QPM 限制缓存', async () => {
      const teamId = mockTeamId;
      const limit = 60;

      // 全局 mock 会自动处理 Redis 调用
      await expect(teamQPM.setCachedTeamQPMLimit(teamId, limit)).resolves.not.toThrow();
    });
  });

  describe('clearTeamQPMLimitCache', () => {
    it('清除团队 QPM 限制缓存', async () => {
      const teamId = mockTeamId;

      // 全局 mock 会自动处理 Redis 调用
      await expect(teamQPM.clearTeamQPMLimitCache(teamId)).resolves.not.toThrow();
    });
  });
});
