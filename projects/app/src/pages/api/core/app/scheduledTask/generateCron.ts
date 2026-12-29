import { isValidCronExpression } from '@fastgpt/global/core/app/scheduledTask/schedule';
import {
  ModelTypeEnum,
  ChatCompletionRequestMessageRoleEnum
} from '@fastgpt/global/core/ai/constants';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  GenerateCronPromptBodySchema,
  GenerateCronPromptResponseSchema,
  type GenerateCronPromptBodyType,
  type GenerateCronPromptResponseType
} from '@fastgpt/global/core/app/scheduledTask/type';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import { createLLMResponse } from '@fastgpt/service/core/ai/llm/request';
import { formatModelChars2Points } from '@fastgpt/service/support/wallet/usage/utils';
import { submitNewUsage } from '@fastgpt/service/support/wallet/usage/submit';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { NextAPI } from '@/service/middleware/entry';

const logger = getLogger(LogCategories.MODULE.APP);

const SYSTEM_PROMPT = `你是 Linux crontab 表达式生成助手。
根据用户用自然语言描述的执行计划，生成一个标准的 5 段 Linux crontab 表达式（分 时 日 月 周，不含秒和年份）。

要求：
1. 只输出 cron 表达式本身，不要输出解释、Markdown 代码块、引号或任何其他文字。
2. 必须恰好 5 个字段，字段之间用一个空格分隔。
3. 星期字段：0-7 表示周日到周六（0 和 7 都表示周日）。
4. 只在确实无法从描述中推断具体数值时使用 * 号；描述里给出的时间、星期、日期必须准确体现在表达式中。`;

/** 从模型输出中提取 cron 表达式（剥掉可能的 Markdown 代码块、引号与多余空白）。 */
const normalizeCronOutput = (raw: string): string | null => {
  const cleaned = raw
    .trim()
    .replace(/^```[a-zA-Z]*\n?/, '')
    .replace(/```$/, '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
  // 模型偶尔在表达式前后补一句说明，优先匹配一行内恰为 5 段的部分
  const lines = cleaned
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const candidates = lines.length ? [lines[0], ...lines.slice(1)] : [cleaned];
  for (const line of candidates) {
    if (line.split(/\s+/).length !== 5) continue;
    if (isValidCronExpression(line)) return line;
  }
  return null;
};

async function handler(
  req: ApiRequestProps<GenerateCronPromptBodyType>
): Promise<GenerateCronPromptResponseType> {
  const {
    body: { prompt }
  } = parseApiInput({
    req,
    bodySchema: GenerateCronPromptBodySchema
  });

  const { teamId, tmbId, isRoot } = await authCert({
    req,
    authToken: true,
    authApiKey: true
  });

  // 使用团队默认的大模型（按当前成员已授权的模型范围挑选）
  const handle = await getTeamModelHandle({ teamId });
  const authorizedIds = await getAuthorizedModelIds({
    actor: { teamId, tmbId, isRoot },
    handle
  });
  const modelData = handle.getDefaultModelData(ModelTypeEnum.llm, {
    authorizedIds,
    optional: true
  });
  if (!modelData) {
    throw new UserError(ModelErrEnum.unConfigured);
  }

  const response = await createLLMResponse({
    teamId,
    throwError: false,
    saveLLMResponseRecord: false,
    timeout: 60000,
    body: {
      model: modelData,
      stream: false,
      messages: [
        { role: ChatCompletionRequestMessageRoleEnum.System, content: SYSTEM_PROMPT },
        { role: ChatCompletionRequestMessageRoleEnum.User, content: prompt }
      ]
    }
  });

  const cron = normalizeCronOutput(response.answerText);
  if (!cron) {
    logger.warn('AI cron generation returned an unparseable expression', {
      modelId: modelData.modelId,
      output: response.answerText.slice(0, 200)
    });
    throw new UserConfigError('Cron 辅助生成失败，请换个描述再试');
  }

  // 用量计费（按模型实际 token 计算积分）
  try {
    const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = response.usage;
    const { totalPoints } = formatModelChars2Points({
      model: modelData,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    });
    await submitNewUsage({
      teamId,
      tmbId,
      appName: 'Cron 辅助生成',
      totalPoints,
      source: UsageSourceEnum.optimize_prompt,
      list: [
        {
          moduleName: 'Cron 辅助生成',
          amount: totalPoints,
          modelId: modelData.modelId,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreationTokens
        }
      ]
    });
  } catch (error) {
    logger.warn('Cron generation usage billing failed', { error });
  }

  return GenerateCronPromptResponseSchema.parse({ cron });
}

export default NextAPI(handler);
