import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { parseLocale } from '@fastgpt/global/common/i18n/utils';
import { createServerTranslator } from '@fastgpt/service/common/i18n/server';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';

/** 后台任务按 App 进程语言渲染提示，失败记录存储渲染后的消息。 */
export const createMigrationTranslator = () =>
  createServerTranslator({
    locale: parseLocale(Intl.DateTimeFormat().resolvedOptions().locale) ?? LangEnum.en,
    namespaces: ['system_migration'],
    resourceLoaders: generatedLoaders
  });
