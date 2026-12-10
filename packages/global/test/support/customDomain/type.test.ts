import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  CreateCustomDomainBodySchema,
  CustomDomainListResponseSchema
} from '@fastgpt/global/openapi/support/customDomain/api';
import {
  CustomDomainProviderReadSchema,
  CustomDomainReadSchema,
  CustomDomainStatusEnum,
  CustomDomainStatusReadSchema,
  ProviderEnum
} from '@fastgpt/global/support/customDomain/type';

describe('customDomain enum read/write contracts', () => {
  it('preserves strict write validation and .enum access for Pro Mongoose schemas', () => {
    expect(CustomDomainStatusEnum.enum).toEqual({
      active: 'active',
      inactive: 'inactive'
    });
    expect(ProviderEnum.enum).toEqual({
      aliyun: 'aliyun',
      tencent: 'tencent',
      volcengine: 'volcengine'
    });

    expect(CustomDomainStatusEnum.safeParse('active').success).toBe(true);
    expect(CustomDomainStatusEnum.safeParse('pending').success).toBe(false);
    expect(ProviderEnum.safeParse('aliyun').success).toBe(true);
    expect(ProviderEnum.safeParse('cloudflare').success).toBe(false);

    expect(
      CreateCustomDomainBodySchema.safeParse({
        domain: 'chat.example.com',
        provider: 'tencent',
        cnameDomain: 'lb.example.com'
      }).success
    ).toBe(true);
    expect(
      CreateCustomDomainBodySchema.safeParse({
        domain: 'chat.example.com',
        provider: 'cloudflare',
        cnameDomain: 'lb.example.com'
      }).success
    ).toBe(false);
  });

  it('degrades unknown cross-version status and provider values to unknown on read without losing record fields', () => {
    expect(CustomDomainStatusReadSchema.parse('active')).toBe('active');
    expect(CustomDomainStatusReadSchema.parse('pending_future')).toBe(UNKNOWN_ENUM_VALUE);
    expect(CustomDomainProviderReadSchema.parse('volcengine')).toBe('volcengine');
    expect(CustomDomainProviderReadSchema.parse('cloudflare')).toBe(UNKNOWN_ENUM_VALUE);

    const parsed = CustomDomainReadSchema.parse({
      teamId: '507f1f77bcf86cd799439011',
      domain: 'future.example.com',
      cnameDomain: 'cname.example.com',
      status: 'pending_future',
      provider: 'cloudflare',
      verifyFile: { path: '/verify.txt', content: 'token' }
    });
    expect(parsed).toEqual({
      teamId: '507f1f77bcf86cd799439011',
      domain: 'future.example.com',
      cnameDomain: 'cname.example.com',
      status: UNKNOWN_ENUM_VALUE,
      provider: UNKNOWN_ENUM_VALUE,
      verifyFile: { path: '/verify.txt', content: 'token' }
    });

    const list = CustomDomainListResponseSchema.parse([
      {
        _id: '68ad85a7463006c963799a05',
        teamId: '507f1f77bcf86cd799439011',
        domain: 'chat.example.com',
        cnameDomain: 'lb.example.com',
        status: 'inactive',
        provider: 'aliyun'
      },
      {
        _id: '68ad85a7463006c963799a06',
        teamId: '507f1f77bcf86cd799439011',
        domain: 'future.example.com',
        cnameDomain: 'lb2.example.com',
        status: 'verifying',
        provider: 'aws'
      }
    ]);
    expect(list[0]).toMatchObject({ status: 'inactive', provider: 'aliyun' });
    expect(list[1]).toMatchObject({
      domain: 'future.example.com',
      status: UNKNOWN_ENUM_VALUE,
      provider: UNKNOWN_ENUM_VALUE
    });
  });
});
