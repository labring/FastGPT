import { UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import {
  ExportUsageBodySchema,
  GetUsageBodySchema,
  GetUsageDashboardBodySchema,
  UsageFilterOptionsBodySchema,
  UsageListItemSchema
} from '../../../../openapi/support/wallet/usage/api';
import { describe, expect, it } from 'vitest';
import { openAPIDocument } from '../../../../openapi/provider/devapi';
import { openAPIPaths, openAPITagGroups } from '../../../../openapi/path';
import { DevApiTagsMap } from '../../../../openapi/tag';
import {
  BillDetailResponseSchema,
  BillItemSchema,
  BillListQuerySchema,
  BillListResponseSchema,
  CheckPayResultResponseSchema,
  CreateBillPropsSchema,
  CreateBillResponseSchema,
  UpdatePaymentPropsSchema
} from '../../../../openapi/support/wallet/bill/api';
import { GetPaysBodySchema, GetPaysResponseSchema } from '../../../../openapi/admin/wallet/pay/api';
import {
  DiscountCouponItemSchema,
  DiscountCouponListResponseSchema
} from '../../../../openapi/support/wallet/discountCoupon/api';
import {
  CreateCouponBodySchema,
  ListCouponResponseSchema
} from '../../../../openapi/admin/wallet/coupon/api';
import {
  DiscountCouponStatusEnum,
  DiscountCouponTypeEnum
} from '../../../../support/wallet/sub/discountCoupon/constants';
import {
  DiscountCouponTypeWriteSchema,
  isKnownDiscountCouponType
} from '../../../../support/wallet/sub/discountCoupon/type';
import {
  UsageCommonFiltersSchema,
  UsageFilterContextSchema
} from '../../../../support/wallet/usage/filter';
import {
  GetTeamHeaderResponseSchema,
  InvoiceRecordsResponseSchema,
  InvoiceSubmitBodySchema,
  UnInvoiceListResponseSchema,
  UpdateTeamHeaderBodySchema
} from '../../../../openapi/support/wallet/bill/invoice/api';
import {
  BillPayWayEnum,
  BillStatusEnum,
  BillTypeEnum
} from '../../../../support/wallet/bill/constants';
import { BillSchema } from '../../../../support/wallet/bill/type';
import { InvoiceStatusEnum } from '../../../../support/wallet/bill/invoice/constants';
import {
  StandardSubLevelEnum,
  SubModeEnum,
  SubTypeEnum
} from '../../../../support/wallet/sub/constants';
import { CouponTypeEnum } from '../../../../support/wallet/sub/coupon/constants';
import { UsageSourceEnum } from '../../../../support/wallet/usage/constants';
import { UsageSourceReadSchema } from '../../../../support/wallet/usage/type';

describe('wallet OpenAPI contracts', () => {
  const routes = {
    '/proApi/support/wallet/bill/balanceConversion': 'get',
    '/proApi/support/wallet/bill/cancel': 'post',
    '/proApi/support/wallet/bill/create': 'post',
    '/proApi/support/wallet/bill/detail': 'get',
    '/proApi/support/wallet/bill/invoice/downloadFile': 'get',
    '/proApi/support/wallet/bill/invoice/records': 'post',
    '/proApi/support/wallet/bill/invoice/submit': 'post',
    '/proApi/support/wallet/bill/invoice/unInvoiceList': 'get',
    '/proApi/support/wallet/bill/list': 'post',
    '/proApi/support/wallet/bill/pay/checkPayResult': 'get',
    '/proApi/support/wallet/bill/pay/updatePayment': 'put',
    '/proApi/support/wallet/coupon/redeem': 'get',
    '/proApi/support/wallet/discountCoupon/list': 'get',
    '/proApi/support/wallet/usage/exportUsage': 'get',
    '/proApi/support/wallet/usage/exportUsage/getDownloadTicket': 'post',
    '/proApi/support/wallet/usage/getDashboardData': 'post',
    '/proApi/support/wallet/usage/getUsage': 'post',
    '/proApi/support/wallet/bill/invoice/account/getTeamHeader': 'get',
    '/proApi/support/wallet/bill/invoice/account/updateHeader': 'post'
  } as const;

  it.each([{ totalTokens: 77 }, { totalTokens: 0 }, { duration: 3 }, { duration: 0 }])(
    'preserves only the STT usage and charged amount: %j',
    (quantity) => {
      const item = UsageListItemSchema.shape.list.element;
      const record = {
        moduleName: 'STT',
        amount: 0.00077,
        ...quantity
      };
      expect(item.parse(record)).toEqual(record);
    }
  );

  it('requires an explicit selection and six translated columns for usage exports', () => {
    const dates = { dateStart: '2026-11-01T00:00:00Z', dateEnd: '2026-11-02T00:00:00Z' };
    const body = {
      ...dates,
      subjectFilter: { type: 'member', ids: [] },
      categoryMap: {},
      objectMap: {},
      title: 'Time,Member,Type,Object,Tokens,Points'
    };
    expect(ExportUsageBodySchema.safeParse(body).success).toBe(true);
    expect(
      ExportUsageBodySchema.safeParse({ ...body, title: 'Time,Member,Source,App,Points' }).success
    ).toBe(false);
    expect(GetUsageBodySchema.safeParse({ ...dates, teamMemberIds: [] }).success).toBe(false);
    expect(
      GetUsageBodySchema.safeParse({ ...dates, subjectFilter: body.subjectFilter }).success
    ).toBe(true);
  });

  it('degrades unknown usage source in response while keeping request enum filters strict', () => {
    expect(UsageSourceReadSchema.parse(UsageSourceEnum.fastgpt)).toBe(UsageSourceEnum.fastgpt);
    expect(UsageSourceReadSchema.parse('legacy_custom_source')).toBe(UNKNOWN_ENUM_VALUE);
    expect(UsageSourceReadSchema.parse(null)).toBe(UNKNOWN_ENUM_VALUE);

    const parsedItem = UsageListItemSchema.parse({
      id: '68ee0bd23d17260b7829b139',
      time: '2026-01-01T08:00:00.000Z',
      appName: 'Legacy App',
      source: 'legacy_custom_source',
      totalPoints: 3,
      list: [],
      sourceMember: { name: 'Member', status: 'active' }
    });
    expect(parsedItem.source).toBe(UNKNOWN_ENUM_VALUE);

    const subjectFilter = { type: 'member', ids: [] };
    expect(GetUsageBodySchema.safeParse({ expectedScope: 'invalid', subjectFilter }).success).toBe(
      false
    );
    expect(
      GetUsageDashboardBodySchema.safeParse({
        subjectFilter,
        dateStart: '2026-01-01T00:00:00+08:00',
        dateEnd: '2026-01-02T00:00:00+08:00',
        unit: 'year'
      }).success
    ).toBe(false);

    const parsedFilterOptions = UsageFilterOptionsBodySchema.parse({
      subjectFilter: { type: 'member', ids: [] },
      extraFutureField: 'ignored'
    });
    expect(parsedFilterOptions).toEqual({
      intent: 'options',
      expectedScope: 'team',
      subjectFilter: { type: 'member', ids: [] }
    });
    expect(parsedFilterOptions).not.toHaveProperty('extraFutureField');

    expect(
      UsageFilterOptionsBodySchema.safeParse({
        intent: 'unknown_intent',
        subjectFilter: { type: 'member', ids: [] }
      }).success
    ).toBe(false);
    expect(
      UsageFilterOptionsBodySchema.safeParse({
        expectedScope: 'invalid',
        subjectFilter: { type: 'member', ids: [] }
      }).success
    ).toBe(false);

    expect(UsageCommonFiltersSchema.parse({ sourceChannel: 'web' }).sourceChannel).toBe('web');
    for (const sourceChannel of ['future_source', UNKNOWN_ENUM_VALUE])
      expect(UsageCommonFiltersSchema.safeParse({ sourceChannel }).success).toBe(false);

    // UsageFilterContextSchema 在读路径将未知 notices 降级为 'unknown'、未知 scope 安全收敛为 'self'
    const parsedContext = UsageFilterContextSchema.parse({
      canManageMembers: true,
      scope: 'future_scope',
      subjectFilter: { type: 'member', ids: [] },
      selectedItems: [],
      notices: ['GROUP_INVALID', 'FUTURE_NOTICE'],
      selectionChanged: false,
      scopeChanged: false,
      resetPagination: false
    });
    expect(parsedContext.scope).toBe('self');
    expect(parsedContext.notices).toEqual(['GROUP_INVALID', UNKNOWN_ENUM_VALUE]);
  });

  it('degrades unknown discount coupon type/status on read while enforcing write schemas strictly', () => {
    expect(isKnownDiscountCouponType(DiscountCouponTypeEnum.monthStandardDiscount70)).toBe(true);
    expect(isKnownDiscountCouponType(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(isKnownDiscountCouponType('future_discount_v9')).toBe(false);

    expect(
      DiscountCouponTypeWriteSchema.safeParse(DiscountCouponTypeEnum.yearStandardDiscount90).success
    ).toBe(true);
    expect(DiscountCouponTypeWriteSchema.safeParse('future_discount_v9').success).toBe(false);
    expect(DiscountCouponTypeWriteSchema.safeParse(UNKNOWN_ENUM_VALUE).success).toBe(false);

    const parsedList = DiscountCouponListResponseSchema.parse([
      {
        _id: '68ee0bd23d17260b7829b139',
        teamId: '68ee0bd23d17260b7829b137',
        type: DiscountCouponTypeEnum.monthStandardDiscount70,
        expiredTime: '2026-02-01T00:00:00.000Z',
        createTime: '2026-01-01T00:00:00.000Z',
        name: 'common:old_user_month_discount_70',
        description: 'common:old_user_month_discount_70_description',
        discount: 0.7,
        iconZh: '/imgs/system/discount70CN.svg',
        iconEn: '/imgs/system/discount70EN.svg',
        status: DiscountCouponStatusEnum.active
      },
      {
        _id: '68ee0bd23d17260b7829b140',
        teamId: '68ee0bd23d17260b7829b137',
        type: 'future_discount_v9',
        expiredTime: '2026-02-01T00:00:00.000Z',
        createTime: '2026-01-02T00:00:00.000Z',
        name: 'common:UnKnow',
        description: '',
        discount: 1,
        iconZh: '',
        iconEn: '',
        status: 'future_status_v9'
      }
    ]);
    expect(parsedList[0]?.type).toBe(DiscountCouponTypeEnum.monthStandardDiscount70);
    expect(parsedList[0]?.status).toBe(DiscountCouponStatusEnum.active);
    expect(parsedList[1]?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(parsedList[1]?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(
      DiscountCouponItemSchema.parse({
        ...parsedList[1],
        type: null,
        status: null
      })
    ).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      status: UNKNOWN_ENUM_VALUE
    });

    // Admin 兑换码写契约严格拒绝未知套餐类型与等级，列表读契约保持宽容降级
    expect(
      CreateCouponBodySchema.safeParse({
        type: CouponTypeEnum.activity,
        subscriptions: [{ type: 'future_sub_type', durationDay: 30 }]
      }).success
    ).toBe(false);
    expect(
      CreateCouponBodySchema.safeParse({
        type: CouponTypeEnum.activity,
        subscriptions: [{ type: SubTypeEnum.standard, durationDay: 30, level: 'platinum' }]
      }).success
    ).toBe(false);
    const listedCoupons = ListCouponResponseSchema.parse([
      {
        key: 'k1',
        expiredAt: '2026-03-24T00:00:00.000Z',
        subscriptions: [{ type: 'future_sub_type', durationDay: 30, level: 'platinum' }]
      }
    ]);
    expect(listedCoupons[0]?.subscriptions[0]).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      level: undefined
    });
  });

  it('registers all wallet routes with their real proApi paths and methods', () => {
    for (const [path, method] of Object.entries(routes)) {
      expect(
        openAPIDocument.paths?.[path]?.[method],
        `${method.toUpperCase()} ${path}`
      ).toBeDefined();
    }

    expect(openAPIPaths['/support/wallet/bill/create']).toBeUndefined();
    expect(openAPIPaths['/support/wallet/discountCoupon/list']).toBeUndefined();
    expect(
      openAPIPaths['/proApi/support/user/team/invoiceAccount/getTeamInvoiceHeader']
    ).toBeUndefined();
    expect(openAPIPaths['/proApi/support/user/team/invoiceAccount/update']).toBeUndefined();
  });

  it('separates orders, invoices, and usage records into different tags', () => {
    expect(openAPIDocument.paths?.['/proApi/support/wallet/bill/create']?.post?.tags).toEqual([
      DevApiTagsMap.walletBill
    ]);
    expect(
      openAPIDocument.paths?.['/proApi/support/wallet/bill/invoice/records']?.post?.tags
    ).toEqual([DevApiTagsMap.walletInvoice]);
    expect(openAPIDocument.paths?.['/proApi/support/wallet/usage/getUsage']?.post?.tags).toEqual([
      DevApiTagsMap.walletUsage
    ]);
    expect(
      openAPIDocument.paths?.['/proApi/support/wallet/bill/invoice/account/getTeamHeader']?.get
        ?.tags
    ).toEqual([DevApiTagsMap.walletInvoice]);
    const invoiceHeaderUpdate =
      openAPIDocument.paths?.['/proApi/support/wallet/bill/invoice/account/updateHeader'];
    expect(invoiceHeaderUpdate?.post?.tags).toEqual([DevApiTagsMap.walletInvoice]);
    expect(invoiceHeaderUpdate?.put).toBeUndefined();
  });

  it('documents updatePayment as PUT', () => {
    const path = openAPIDocument.paths?.['/proApi/support/wallet/bill/pay/updatePayment'];
    expect(path?.put).toBeDefined();
    expect(path?.post).toBeUndefined();
  });

  it('supports fractional subscription months in historical coupon bills', () => {
    const bill = BillItemSchema.parse({
      _id: '68ee0bd23d17260b7829b137',
      teamId: '68ee0bd23d17260b7829b138',
      tmbId: '68ee0bd23d17260b7829b139',
      createTime: '2026-01-01T00:00:00.000Z',
      orderId: 'coupon-order',
      status: BillStatusEnum.SUCCESS,
      type: BillTypeEnum.extraPoints,
      price: 0,
      metadata: {
        payWay: BillPayWayEnum.coupon,
        month: '12.17'
      }
    });

    expect(bill.metadata.month).toBe(12.17);
  });

  it('preserves decimal points when reading legacy order metadata and coupon details', () => {
    const bill = BillDetailResponseSchema.parse({
      _id: '68ee0bd23d17260b7829b137',
      teamId: '68ee0bd23d17260b7829b138',
      tmbId: '68ee0bd23d17260b7829b139',
      createTime: '2026-01-01T00:00:00.000Z',
      orderId: 'decimal-coupon-order',
      status: BillStatusEnum.SUCCESS,
      type: BillTypeEnum.extraPoints,
      price: 0,
      metadata: { payWay: BillPayWayEnum.coupon, extraPoints: 10000.5, totalPoints: 0.125 },
      couponDetail: {
        key: 'decimal-coupon',
        type: CouponTypeEnum.activity,
        subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 30, totalPoints: 10000.5 }]
      }
    });

    expect(bill.metadata).toMatchObject({ extraPoints: 10000.5, totalPoints: 0.125 });
    expect(bill.couponDetail?.subscriptions[0].totalPoints).toBe(10000.5);
  });

  it('degrades unknown couponDetail enums and empty legacy sub levels on BillDetailResponseSchema', () => {
    const bill = BillDetailResponseSchema.parse({
      _id: '68ee0bd23d17260b7829b137',
      teamId: '68ee0bd23d17260b7829b138',
      tmbId: '68ee0bd23d17260b7829b139',
      createTime: '2026-01-01T00:00:00.000Z',
      orderId: 'coupon-legacy-enum-order',
      status: BillStatusEnum.SUCCESS,
      type: BillTypeEnum.extraPoints,
      price: 0,
      metadata: { payWay: BillPayWayEnum.coupon, extraPoints: 500 },
      couponDetail: {
        key: 'legacy-enum-coupon',
        type: 'future_coupon_type',
        subscriptions: [
          { type: 'future_sub_type', durationDay: 30, level: 'future_level' },
          { type: SubTypeEnum.extraPoints, durationDay: 30, level: '', totalPoints: 500 }
        ]
      }
    });

    expect(bill.couponDetail).toEqual({
      key: 'legacy-enum-coupon',
      type: 'unknown',
      subscriptions: [
        { type: 'unknown', durationDay: 30, level: undefined },
        { type: SubTypeEnum.extraPoints, durationDay: 30, level: undefined, totalPoints: 500 }
      ]
    });
  });

  it('strips internal wecomLicense fulfillment errors from team bill list and detail while retaining admin reconciliation view', () => {
    const rawBill = {
      _id: '68ee0bd23d17260b7829b137',
      teamId: '68ee0bd23d17260b7829b138',
      tmbId: '68ee0bd23d17260b7829b139',
      createTime: '2026-01-01T00:00:00.000Z',
      orderId: 'wecom-ord-1',
      status: BillStatusEnum.SUCCESS,
      type: BillTypeEnum.standSubPlan,
      price: 9900,
      metadata: {
        payWay: BillPayWayEnum.wecom,
        month: 12,
        wecomLicense: {
          buyStatus: 'failed',
          buyCount: 10,
          buyError: 'invalid provider token',
          renewStatus: 'none'
        }
      }
    };

    const listRes = BillListResponseSchema.parse({ total: 1, list: [rawBill] });
    expect(listRes.list[0]?.metadata.payWay).toBe(BillPayWayEnum.wecom);
    expect(listRes.list[0]?.metadata).not.toHaveProperty('wecomLicense');

    const detailRes = BillDetailResponseSchema.parse(rawBill);
    expect(detailRes.metadata.payWay).toBe(BillPayWayEnum.wecom);
    expect(detailRes.metadata).not.toHaveProperty('wecomLicense');

    const adminRes = GetPaysResponseSchema.parse({
      total: 1,
      list: [{ ...rawBill, username: 'owner-user' }]
    });
    expect(adminRes.list[0]?.metadata).toMatchObject({
      payWay: BillPayWayEnum.wecom,
      wecomLicense: {
        buyStatus: 'failed',
        buyError: 'invalid provider token'
      }
    });
  });

  it('requires nonnegative safe integer amounts when purchasing points or creating coupons', () => {
    const createOrder = (extraPoints: number | string) => ({
      type: BillTypeEnum.extraPoints,
      extraPoints,
      month: 1
    });
    const createCoupon = (totalPoints: number | string) => ({
      type: CouponTypeEnum.activity,
      subscriptions: [{ type: SubTypeEnum.extraPoints, durationDay: 30, totalPoints }]
    });
    expect(CreateBillPropsSchema.parse(createOrder('666667'))).toMatchObject({
      extraPoints: 666667
    });
    expect(CreateCouponBodySchema.parse(createCoupon('666667')).subscriptions[0].totalPoints).toBe(
      666667
    );
    for (const points of [666666.7, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(CreateBillPropsSchema.safeParse(createOrder(points)).success).toBe(false);
      expect(CreateCouponBodySchema.safeParse(createCoupon(points)).success).toBe(false);
    }
    expect(CreateBillPropsSchema.safeParse({ ...createOrder(666667), month: 1.5 }).success).toBe(
      false
    );
  });

  it('validates and normalizes partial customConfig on CreateCouponBodySchema', () => {
    const buildBody = (customConfig: unknown) => ({
      type: CouponTypeEnum.activity,
      subscriptions: [
        {
          type: SubTypeEnum.standard,
          level: 'custom',
          durationDay: 30,
          totalPoints: 5000,
          customConfig
        }
      ]
    });

    expect(
      CreateCouponBodySchema.parse(
        buildBody({
          maxTeamMember: 25,
          customDomain: 0,
          enableSandbox: false,
          ticketResponseTime: null,
          maxAppAmount: undefined
        })
      ).subscriptions[0].customConfig
    ).toEqual({
      maxTeamMember: 25,
      customDomain: 0,
      enableSandbox: false
    });

    expect(
      CreateCouponBodySchema.parse(buildBody({ ticketResponseTime: null })).subscriptions[0]
        .customConfig
    ).toBeUndefined();

    expect(CreateCouponBodySchema.safeParse(buildBody({ maxTeamMember: '25' })).success).toBe(
      false
    );
    expect(
      CreateCouponBodySchema.safeParse(buildBody({ maxTeamMember: 'not-a-number' })).success
    ).toBe(false);
    expect(CreateCouponBodySchema.safeParse(buildBody({ enableSandbox: 'yes' })).success).toBe(
      false
    );
    expect(CreateCouponBodySchema.safeParse(buildBody('not-an-object')).success).toBe(false);
    expect(CreateCouponBodySchema.safeParse(buildBody('')).success).toBe(false);
  });

  it('preserves paid amount across the database and admin response contracts', () => {
    const bill = {
      _id: '68ee0bd23d17260b7829b137',
      teamId: '68ee0bd23d17260b7829b138',
      tmbId: '68ee0bd23d17260b7829b139',
      createTime: '2026-01-01T00:00:00.000Z',
      orderId: 'bank-coupon-order',
      status: BillStatusEnum.SUCCESS,
      type: BillTypeEnum.extraPoints,
      price: 100,
      paidAmount: 80,
      metadata: {
        payWay: BillPayWayEnum.bank
      }
    };

    expect(BillSchema.parse(bill)).toMatchObject({ paidAmount: 80 });
    expect(
      GetPaysResponseSchema.parse({
        list: [{ ...bill, username: 'billing@example.com' }],
        total: 1
      }).list[0]
    ).toMatchObject({ paidAmount: 80 });
  });

  it('keeps Mongo bill IDs when preparing an invoice submission', () => {
    const billId = '68ee0bd23d17260b7829b137';
    const bills = UnInvoiceListResponseSchema.parse([
      {
        _id: billId,
        price: 9900,
        type: BillTypeEnum.standSubPlan,
        createTime: '2026-01-01T00:00:00.000Z',
        orderId: 'invoice-order'
      }
    ]);

    expect(bills[0]._id).toBe(billId);
    expect(InvoiceSubmitBodySchema.shape.billIdList.parse(bills.map((bill) => bill._id))).toEqual([
      billId
    ]);

    const fallbackBills = UnInvoiceListResponseSchema.parse([
      {
        _id: billId,
        price: 9900,
        type: 'futureBillType',
        createTime: '2026-01-01T00:00:00.000Z',
        orderId: 'invoice-order-future'
      }
    ]);
    expect(fallbackBills[0].type).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('fills the legacy missing invoice contact phone with a placeholder and degrades unknown numeric status to undefined', () => {
    const response = InvoiceRecordsResponseSchema.parse({
      list: [
        {
          _id: '68ad85a7463006c963799a01',
          teamId: '68ad85a7463006c963799a02',
          amount: 9900,
          status: InvoiceStatusEnum.submitted,
          createTime: '2026-01-01T00:00:00.000Z',
          billIdList: ['68ad85a7463006c963799a03'],
          teamName: 'Example Team',
          unifiedCreditCode: '91110000MA1234567X',
          needSpecialInvoice: false,
          emailAddress: 'billing@example.com'
        },
        {
          _id: '68ad85a7463006c963799a04',
          teamId: '68ad85a7463006c963799a02',
          amount: 9900,
          status: 99,
          createTime: '2026-01-01T00:00:00.000Z',
          billIdList: ['68ad85a7463006c963799a03'],
          teamName: 'Example Team',
          unifiedCreditCode: '91110000MA1234567X',
          needSpecialInvoice: false,
          emailAddress: 'billing@example.com'
        }
      ],
      total: 2
    });

    expect(response.list[0].contactPhone).toBe('-');
    expect(response.list[0].status).toBe(InvoiceStatusEnum.submitted);
    expect(response.list[1].status).toBeUndefined();
  });

  it('normalizes empty, null or whitespace invoice contact phone in team header to undefined', () => {
    const cases = ['', '   ', null, undefined];
    for (const phone of cases) {
      const response = GetTeamHeaderResponseSchema.parse({
        teamName: 'Example Team',
        unifiedCreditCode: '91110000MA1234567X',
        needSpecialInvoice: false,
        emailAddress: 'billing@example.com',
        contactPhone: phone
      });
      expect(response.contactPhone).toBeUndefined();
    }

    const validResponse = GetTeamHeaderResponseSchema.parse({
      teamName: 'Example Team',
      unifiedCreditCode: '91110000MA1234567X',
      needSpecialInvoice: false,
      emailAddress: 'billing@example.com',
      contactPhone: ' 13800138000 '
    });
    expect(validResponse.contactPhone).toBe('13800138000');

    const updateBody = UpdateTeamHeaderBodySchema.parse({
      teamName: 'Example Team',
      unifiedCreditCode: '91110000MA1234567X',
      needSpecialInvoice: false,
      emailAddress: 'billing@example.com',
      contactPhone: ''
    });
    expect(updateBody.contactPhone).toBeUndefined();

    const submitBody = InvoiceSubmitBodySchema.parse({
      amount: 9900,
      billIdList: ['68ee0bd23d17260b7829b137'],
      teamName: 'Example Team',
      unifiedCreditCode: '91110000MA1234567X',
      needSpecialInvoice: false,
      emailAddress: 'billing@example.com',
      contactPhone: ''
    });
    expect(submitBody.contactPhone).toBeUndefined();
  });

  it('omits empty request and response placeholders', () => {
    const balanceConversion =
      openAPIDocument.paths?.['/proApi/support/wallet/bill/balanceConversion']?.get;
    const cancel = openAPIDocument.paths?.['/proApi/support/wallet/bill/cancel']?.post;
    const submit = openAPIDocument.paths?.['/proApi/support/wallet/bill/invoice/submit']?.post;
    const updateHeader =
      openAPIDocument.paths?.['/proApi/support/wallet/bill/invoice/account/updateHeader']?.post;

    expect(balanceConversion?.parameters).toBeUndefined();
    expect(balanceConversion?.responses?.[200]?.content).toBeUndefined();
    expect(cancel?.responses?.[200]?.content).toBeUndefined();
    expect(submit?.responses?.[200]?.content).toBeUndefined();
    expect(updateHeader?.responses?.[200]?.content).toBeUndefined();
  });

  it('degrades unknown bill read enums, allows omitted payWay, and keeps write/filter enums strict', () => {
    const baseBill = {
      _id: '68ee0bd23d17260b7829b137',
      teamId: '68ee0bd23d17260b7829b138',
      tmbId: '68ee0bd23d17260b7829b139',
      createTime: '2026-01-01T00:00:00.000Z',
      orderId: 'bill-enum-order',
      status: BillStatusEnum.SUCCESS,
      type: BillTypeEnum.standSubPlan,
      price: 9900
    };

    // 1. BillSchema 与管理端 GetPaysResponseSchema 在读路径将未知 status/type 降级为 'unknown'（对齐 Pro 账单读契约），metadata 枚举按可选回退降级为 undefined
    expect(
      BillSchema.parse({
        ...baseBill,
        metadata: {
          payWay: 'retired_channel',
          subMode: 'quarter',
          standSubLevel: 'platinum'
        }
      }).metadata
    ).toEqual({
      payWay: undefined,
      subMode: undefined,
      standSubLevel: undefined
    });
    expect(
      BillSchema.parse({ ...baseBill, metadata: { month: 1 } }).metadata.payWay
    ).toBeUndefined();
    expect(
      BillSchema.parse({
        ...baseBill,
        status: 'INVALID_STATUS',
        type: 'INVALID_TYPE',
        metadata: {}
      })
    ).toMatchObject({
      status: UNKNOWN_ENUM_VALUE,
      type: UNKNOWN_ENUM_VALUE
    });

    // 2. 客户端读契约兼容缺失 payWay（修复历史退场渠道 500 回归），并将跨版本未知字符串降级为 'unknown'
    const omittedPayWayItem = BillItemSchema.parse({
      ...baseBill,
      metadata: { month: 1 }
    });
    expect(omittedPayWayItem.metadata.payWay).toBeUndefined();
    expect(omittedPayWayItem.metadata.subMode).toBeUndefined();
    expect(omittedPayWayItem.metadata.standSubLevel).toBeUndefined();

    const unknownDetail = BillDetailResponseSchema.parse({
      ...baseBill,
      status: 'PROCESSING_V2',
      type: 'future_bill_type',
      metadata: {
        payWay: 'apple_pay',
        subMode: 'quarter',
        standSubLevel: 'platinum',
        customExtra: 'kept'
      },
      couponDetail: {
        key: 'coupon-future',
        type: 'partner_v2',
        subscriptions: [
          {
            type: 'future_sub_type',
            durationDay: 30,
            level: 'platinum'
          },
          {
            type: SubTypeEnum.extraPoints,
            durationDay: 30
          }
        ]
      }
    });
    expect(unknownDetail.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(unknownDetail.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(unknownDetail.metadata).toMatchObject({
      payWay: UNKNOWN_ENUM_VALUE,
      subMode: UNKNOWN_ENUM_VALUE,
      standSubLevel: UNKNOWN_ENUM_VALUE,
      customExtra: 'kept'
    });
    expect(unknownDetail.couponDetail?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(unknownDetail.couponDetail?.subscriptions[0]).toMatchObject({
      type: UNKNOWN_ENUM_VALUE
    });
    expect(unknownDetail.couponDetail?.subscriptions[0]?.level).toBeUndefined();
    expect(unknownDetail.couponDetail?.subscriptions[1]?.type).toBe(SubTypeEnum.extraPoints);
    expect(unknownDetail.couponDetail?.subscriptions[1]?.level).toBeUndefined();

    expect(
      CreateBillResponseSchema.parse({
        payUrl: 'https://pay.example.com/1',
        readPrice: 99,
        payment: 'apple_pay'
      }).payment
    ).toBe(UNKNOWN_ENUM_VALUE);
    expect(
      CheckPayResultResponseSchema.parse({
        status: 'PROCESSING_V2'
      }).status
    ).toBe(UNKNOWN_ENUM_VALUE);

    const adminPays = GetPaysResponseSchema.parse({
      total: 1,
      list: [
        {
          ...baseBill,
          status: 'FUTURE_STATUS',
          type: 'futureBillType',
          username: 'owner',
          metadata: {
            payWay: 'retired_channel',
            subMode: 'quarter',
            standSubLevel: 'platinum',
            wecomLicense: { buyStatus: 'failed' }
          }
        }
      ]
    });
    expect(adminPays.list[0]).toMatchObject({
      status: UNKNOWN_ENUM_VALUE,
      type: UNKNOWN_ENUM_VALUE
    });
    expect(adminPays.list[0]?.metadata).toMatchObject({
      payWay: undefined,
      subMode: undefined,
      standSubLevel: undefined,
      wecomLicense: { buyStatus: 'failed' }
    });

    // 3. 写操作与查询筛选入参严格拒绝未知枚举
    expect(BillListQuerySchema.parse({ type: 'other' }).type).toBe('other');
    expect(BillListQuerySchema.parse({ type: BillTypeEnum.standSubPlan }).type).toBe(
      BillTypeEnum.standSubPlan
    );
    expect(BillListQuerySchema.safeParse({ type: 'future_type' }).success).toBe(false);
    expect(BillListQuerySchema.safeParse({ type: UNKNOWN_ENUM_VALUE }).success).toBe(false);

    expect(
      CreateBillPropsSchema.parse({
        type: BillTypeEnum.standSubPlan,
        level: StandardSubLevelEnum.basic,
        subMode: SubModeEnum.month
      })
    ).toMatchObject({
      level: StandardSubLevelEnum.basic,
      subMode: SubModeEnum.month
    });
    expect(
      CreateBillPropsSchema.safeParse({
        type: BillTypeEnum.standSubPlan,
        level: UNKNOWN_ENUM_VALUE,
        subMode: SubModeEnum.month
      }).success
    ).toBe(false);
    expect(
      CreateBillPropsSchema.safeParse({
        type: BillTypeEnum.standSubPlan,
        level: StandardSubLevelEnum.basic,
        subMode: 'quarter'
      }).success
    ).toBe(false);

    expect(
      UpdatePaymentPropsSchema.parse({
        billId: baseBill._id,
        payWay: BillPayWayEnum.wx
      }).payWay
    ).toBe(BillPayWayEnum.wx);
    expect(
      UpdatePaymentPropsSchema.safeParse({
        billId: baseBill._id,
        payWay: UNKNOWN_ENUM_VALUE
      }).success
    ).toBe(false);

    expect(GetPaysBodySchema.safeParse({ type: 'future_type' }).success).toBe(false);
    expect(GetPaysBodySchema.safeParse({ status: 'PROCESSING_V2' }).success).toBe(false);
  });

  it('maps null and empty paidAmount or month to undefined while accepting partial refundData and custom activitySource in GetPaysResponseSchema', () => {
    const baseBill = {
      _id: '68ee0bd23d17260b7829b137',
      teamId: '68ee0bd23d17260b7829b138',
      tmbId: '68ee0bd23d17260b7829b139',
      createTime: '2026-01-01T00:00:00.000Z',
      orderId: 'null-paid-order',
      status: BillStatusEnum.SUCCESS,
      type: BillTypeEnum.balance,
      price: 100
    };

    expect(
      BillSchema.parse({
        ...baseBill,
        paidAmount: null,
        metadata: { payWay: BillPayWayEnum.wx, month: null }
      })
    ).toMatchObject({
      paidAmount: undefined,
      metadata: { payWay: BillPayWayEnum.wx, month: undefined }
    });

    expect(
      BillSchema.parse({
        ...baseBill,
        paidAmount: '',
        metadata: { payWay: BillPayWayEnum.wx, month: '' }
      })
    ).toMatchObject({
      paidAmount: undefined,
      metadata: { payWay: BillPayWayEnum.wx, month: undefined }
    });

    expect(
      BillSchema.parse({
        ...baseBill,
        paidAmount: 0,
        metadata: { payWay: BillPayWayEnum.wx, month: 0 }
      })
    ).toMatchObject({
      paidAmount: 0,
      metadata: { payWay: BillPayWayEnum.wx, month: 0 }
    });

    expect(
      BillItemSchema.parse({
        ...baseBill,
        paidAmount: null,
        refundData: null,
        metadata: { payWay: BillPayWayEnum.wx, month: '' }
      })
    ).toMatchObject({
      paidAmount: undefined,
      refundData: undefined,
      metadata: { payWay: BillPayWayEnum.wx, month: undefined }
    });

    const paysRes = GetPaysResponseSchema.parse({
      list: [
        {
          ...baseBill,
          username: 'legacy@example.com',
          paidAmount: null,
          refundData: { amount: 12 },
          metadata: { activitySource: 'customPromo', month: null }
        },
        {
          ...baseBill,
          _id: '68ee0bd23d17260b7829b140',
          orderId: 'str-paid-order',
          username: 'legacy@example.com',
          paidAmount: '12.5',
          refundData: null,
          metadata: { activitySource: null }
        }
      ],
      total: 2
    });
    expect(paysRes.list[0].paidAmount).toBeUndefined();
    expect(paysRes.list[0].refundData).toEqual({ amount: 12 });
    expect(paysRes.list[0].metadata.activitySource).toBe('customPromo');
    expect(paysRes.list[0].metadata.month).toBeUndefined();
    expect(paysRes.list[1].paidAmount).toBe(12.5);
    expect(paysRes.list[1].refundData).toBeUndefined();
    expect(paysRes.list[1].metadata.activitySource).toBeUndefined();
  });

  it('groups wallet tags under auxiliary wallet', () => {
    const walletGroup = openAPITagGroups.find((group) => group.name === '辅助-钱包');
    const userGroup = openAPITagGroups.find((group) => group.name === '辅助-用户体系');

    expect(walletGroup?.tags).toEqual([
      DevApiTagsMap.walletBill,
      DevApiTagsMap.walletUsage,
      DevApiTagsMap.walletInvoice,
      DevApiTagsMap.walletDiscountCoupon
    ]);
    expect(userGroup?.tags).not.toEqual(
      expect.arrayContaining([
        DevApiTagsMap.walletBill,
        DevApiTagsMap.walletUsage,
        DevApiTagsMap.walletInvoice,
        DevApiTagsMap.walletDiscountCoupon
      ])
    );
  });
});
