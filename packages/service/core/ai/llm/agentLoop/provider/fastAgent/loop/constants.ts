import type { I18nStringType } from '@fastgpt/global/common/i18n/type';

export const repeatedBatchLimit = 5;

export const repeatedBatchReminder =
  "You have repeatedly requested the same tools with the same arguments. Do not repeat the last batch. Use the existing results to answer in the user's language and state what remains incomplete. If essential information is missing, only request tools or arguments that can provide new information.";

export const repeatedBatchError: I18nStringType = {
  en: 'Repeated tool calls stopped. The last batch was not executed. Check the previous results before continuing.',
  'zh-CN': '已停止重复调用，本批工具未执行。请核对已有结果后再继续。',
  'zh-Hant': '已停止重複呼叫，本批工具未執行。請核對已有結果後再繼續。',
  'ko-KR':
    '반복 호출을 중단했습니다. 이번 도구 호출은 실행되지 않았습니다. 이전 결과를 확인한 후 계속하세요.',
  'tr-TR':
    'Yinelenen araç çağrıları durduruldu. Son çağrı grubu çalıştırılmadı. Devam etmeden önce önceki sonuçları kontrol edin.',
  ar: 'توقفت استدعاءات الأدوات المتكررة. لم تُنفذ الدفعة الأخيرة. راجع النتائج السابقة قبل المتابعة.'
};
