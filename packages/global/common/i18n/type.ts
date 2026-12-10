import z from 'zod';
import type { ZodOpenApiMetadata } from 'zod-openapi';
import { fallbackEnum } from '../zod/enum';

export const I18nStringSchema = z.object({
  en: z.string(),
  'zh-CN': z.string(),
  'zh-Hant': z.string().optional(),
  'ko-KR': z.string().optional(),
  'tr-TR': z.string().optional(),
  ar: z.string().optional()
});
export type I18nStringType = z.infer<typeof I18nStringSchema>;

export enum LangEnum {
  'zh_CN' = 'zh-CN',
  'zh_Hant' = 'zh-Hant',
  'en' = 'en',
  'ko_KR' = 'ko-KR',
  'tr_TR' = 'tr-TR',
  'ar' = 'ar'
}

export type localeType = `${LangEnum}`;
export const LocaleList = ['en', 'zh-CN', 'zh-Hant', 'ko-KR', 'tr-TR', 'ar'] as const;

// 保留必填与非空白字符串校验，仅将当前版本不识别的非空语言标识回退为英文。
export const LanguageSchema = z
  .string()
  .trim()
  .min(1)
  .pipe(fallbackEnum(LocaleList, LangEnum.en))
  .meta({
    description: '用户语言偏好',
    override: ({ jsonSchema }) => {
      delete jsonSchema.minLength;
      jsonSchema.type = 'string';
      jsonSchema.enum = [...LocaleList];
    }
  } satisfies Pick<ZodOpenApiMetadata, 'description' | 'override'>);

export const langMap = {
  [LangEnum.en]: {
    label: 'English(US)',
    avatar: 'common/language/America'
  },
  [LangEnum.zh_CN]: {
    label: '简体中文',
    avatar: 'common/language/China'
  },
  [LangEnum.zh_Hant]: {
    label: '繁体中文',
    avatar: 'common/language/China'
  },
  [LangEnum.ko_KR]: {
    label: '한국어 (대한민국)',
    avatar: 'common/language/SouthKorea'
  },
  [LangEnum.tr_TR]: {
    label: 'Türkçe (Türkiye)',
    avatar: 'common/language/Turkey'
  },
  [LangEnum.ar]: {
    label: 'العربية',
    avatar: 'common/language/translate'
  }
};

export const I18nUnionStringSchema = z.union([I18nStringSchema, z.string()]);
export type I18nUnionStringType = z.infer<typeof I18nUnionStringSchema>;
