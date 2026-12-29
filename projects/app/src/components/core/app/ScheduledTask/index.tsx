/**
 * 定时任务 modal — implements the Figma design (file「工作流」, page「定时任务」,
 * frames「通用对话框」800×673 / 800×1030). Sizes, spacing, colors and type styles
 * below are read from that file; anything the file does not define is kept from the
 * previous behaviour.
 *
 * Left (204px): 「任务列表」+「新建」, rows (name + Switch, red dot when invalid).
 * Right: name + edit; 执行计划 (summary + rule-type tabs + fields); 全局变量; 预设输入
 *   (文字输入 textarea, 文件上传 dashed area). No task configured → centred empty state.
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'next-i18next';
import {
  Box,
  Button,
  Flex,
  Grid,
  Input,
  Select,
  Spinner,
  Switch,
  Text,
  Textarea
} from '@chakra-ui/react';
import Image from 'next/image';
import { useTranslation } from 'next-i18next';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { getTimezoneOffset, timeZoneList } from '@fastgpt/global/common/time/timezone';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import MyModal from '@fastgpt/web/components/common/MyModal';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import {
  SCHEDULED_TASK_LIMIT,
  type ScheduledRuleType,
  type ScheduledTaskClientItemType,
  type ScheduledTaskInputType
} from '@fastgpt/global/core/app/scheduledTask/type';
import { postGenerateCron } from '@/web/core/app/scheduledTask/api';
import { nextRunAt } from '@fastgpt/global/core/app/scheduledTask/schedule';

/** 工作副本任务项；新建草稿在创建前没有客户端 ID。 */
type AppScheduledTaskType = Omit<ScheduledTaskClientItemType, 'id'> & { id?: string };
type AppScheduledTaskRuleType = ScheduledRuleType;

const INTERVAL_UNIT_BOUNDS = { minute: 59, hour: 23, day: 30 } as const;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0] as const;

/** 静态注册的星期标签（i18n key 必须为完整字面量，禁止模板插值）。 */
const getWeekdayLabels = (t: TFunction): Record<number, string> => ({
  0: t('app:scheduled_task_weekday_0'),
  1: t('app:scheduled_task_weekday_1'),
  2: t('app:scheduled_task_weekday_2'),
  3: t('app:scheduled_task_weekday_3'),
  4: t('app:scheduled_task_weekday_4'),
  5: t('app:scheduled_task_weekday_5'),
  6: t('app:scheduled_task_weekday_6')
});

const getIntervalUnitLabels = (t: TFunction) => ({
  minute: t('app:scheduled_task_interval_unit_minute'),
  hour: t('app:scheduled_task_interval_unit_hour'),
  day: t('app:scheduled_task_interval_unit_day')
});

type ValidationIssue = { path: string; message: string };

const ISSUE_FIELD_IDS: Record<string, string> = {
  name: 'st-title-input',
  'rule.time': 'st-rule-time',
  'rule.weekdays': 'st-rule-weekdays',
  'rule.intervalValue': 'st-rule-interval',
  'rule.startAt': 'st-rule-start',
  'rule.endAt': 'st-rule-end',
  'rule.runAt': 'st-rule-run-at',
  'rule.cronString': 'st-rule-cron'
};

const pad2 = (n: number) => String(n).padStart(2, '0');

const isoToDateStr = (iso: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const isoToTimeStr = (iso: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

const DATETIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const combineDateTimeToIso = (dateStr: string, timeStr: string) => {
  if (!dateStr || !DATETIME_PATTERN.test(timeStr)) return '';
  const d = new Date(`${dateStr}T${timeStr}`);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
};

const formatOffset = (timezone: string) => {
  try {
    const off = getTimezoneOffset(timezone);
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    return `UTC${sign}${pad2(Math.floor(abs))}:${pad2(Math.round((abs % 1) * 60))}`;
  } catch {
    return 'UTC+00:00';
  }
};

const displayTime = (time: string) => {
  if (!TIME_PATTERN.test(time)) return '';
  const [h, m] = time.split(':');
  return `${Number(h)}:${m}`;
};

/**
 * 执行时区下拉选项（Figma:「Asia/Shanghai (UTC+8:00)」— 值在前，偏移小时不补零、分钟两位）。
 * 浏览器与旧记录可能保留列表未收录的有效 IANA 别名，缺省时补一个当前值选项。
 */
const timezoneOptions = (current?: string) => {
  const offsetLabel = (time: number) => {
    const sign = time < 0 ? '-' : '+';
    const minutes = Math.round(Math.abs(time) * 60);
    return `UTC${sign}${Math.floor(minutes / 60)}:${pad2(minutes % 60)}`;
  };
  const options = timeZoneList.map((item) => ({
    value: item.value,
    label: item.value === 'UTC' ? 'UTC' : `${item.value} (${offsetLabel(item.time)})`
  }));
  if (current && !options.some((option) => option.value === current)) {
    return [{ value: current, label: current }, ...options];
  }
  return options;
};

/** Client mirror of backend validateScheduledRule — 即时校验, same semantics. */
const validateRuleOnly = (
  rule: AppScheduledTaskRuleType,
  t: TFunction,
  now = new Date()
): ValidationIssue[] => {
  const issues: ValidationIssue[] = [];

  if ((rule.type === 'daily' || rule.type === 'weekly') && !TIME_PATTERN.test(rule.time)) {
    issues.push({ path: 'rule.time', message: t('app:scheduled_task_time_invalid') });
  }

  if (rule.type === 'weekly' && rule.weekdays.length === 0) {
    issues.push({ path: 'rule.weekdays', message: t('app:scheduled_task_weekdays_required') });
  }

  if (rule.type === 'interval') {
    const bound = INTERVAL_UNIT_BOUNDS[rule.intervalUnit];
    if (
      !Number.isInteger(rule.intervalValue) ||
      rule.intervalValue < 1 ||
      rule.intervalValue > bound
    ) {
      issues.push({
        path: 'rule.intervalValue',
        message: t('app:scheduled_task_interval_invalid')
      });
    }
  }

  if (rule.type === 'once') {
    const run = Date.parse(rule.runAt);
    if (Number.isNaN(run) || run <= now.getTime()) {
      issues.push({ path: 'rule.runAt', message: t('app:scheduled_task_once_time_invalid') });
    }
  }

  if (rule.type === 'cron') {
    const fields = rule.cronString.trim().split(/\s+/).filter(Boolean);
    // 5 段之外还要求能被 cron 解析（如 0 25 * * * 段数对但小时越界 → 表达式无效）
    if (fields.length !== 5 || !nextRunAt(rule)) {
      issues.push({ path: 'rule.cronString', message: t('app:scheduled_task_cron_invalid') });
    }
  }

  return issues;
};

/** Client mirror of backend validateScheduledTask. */
const validateTask = (
  task: AppScheduledTaskType,
  variables: VariableItemType[],
  t: TFunction,
  now = new Date()
): ValidationIssue[] => {
  const issues = validateRuleOnly(task.rule, t, now);

  if (!task.name.trim()) {
    issues.push({ path: 'name', message: t('app:scheduled_task_name_required') });
  }

  // 必填变量以变量定义为准（未绑定 = 用默认值；默认值也为空才算未填）。
  const requiredEmpty = variables.some((variable) => {
    if (!variable.required) return false;
    const bound = task.globalVariables.find((v) => v.key === variable.key);
    const value = bound?.value ?? String(variable.defaultValue ?? '');
    return value.trim() === '';
  });
  if (requiredEmpty) {
    issues.push({ path: 'globalVariables', message: t('app:scheduled_task_global_vars_required') });
  }

  return issues;
};

const normalizeForCompare = (task: AppScheduledTaskType, variables: VariableItemType[]) => {
  const globalVariables = variables.map((variable) => {
    const bound = task.globalVariables.find((v) => v.key === variable.key);
    return { key: variable.key, value: bound?.value ?? String(variable.defaultValue ?? '') };
  });
  return JSON.stringify({
    name: task.name.trim(),
    rule: task.rule,
    globalVariables,
    presetText: task.presetText || '',
    files: task.files || []
  });
};

const normalizeForSave = (
  task: AppScheduledTaskType,
  variables: VariableItemType[]
): ScheduledTaskInputType => ({
  name: task.name,
  enabled: task.enabled,
  rule: task.rule,
  globalVariables: variables.map((variable) => {
    const bound = task.globalVariables.find((v) => v.key === variable.key);
    return {
      key: variable.key,
      value: bound?.value ?? String(variable.defaultValue ?? '')
    };
  }),
  presetText: task.presetText || '',
  files: task.files ?? []
});

/* ---- Tokens read from the Figma file (page「定时任务」, frame「通用对话框」) ---- */
const C = {
  outline: '#E8EBF0', // light/general/outline-low
  surfaceLow: '#F7F8FA', // light/general/surface-low
  onSurface: '#111824',
  onSurfaceLow: '#667085', // light/general/on-surface-lowest
  listText: '#485264', // light/general/on-surface-low (unselected task name)
  label: '#24282C', // Gray modern/900
  primary: '#3370FF',
  primaryText: '#2B5FD9',
  primaryDisabled: '#3370FF4D', // light/fastgpt/primary-opacity-0.3
  error: '#D92D20',
  errorRing: '#D92D2026', // light/error
  uploadOutline: '#C4CBD7', // outline-high
  selectedBg: '#F0F4FF'
} as const;

/** Input / dropdown / textarea box spec shared by every control in the dialog. */
const controlStyle = {
  h: '32px',
  borderRadius: '6px',
  borderColor: C.outline,
  px: '12px',
  py: '8px',
  fontSize: '12px',
  lineHeight: '16px',
  fontWeight: 400,
  color: C.label
} as const;

const ICON = {
  add: '/imgs/scheduled-task/add.svg',
  edit: '/imgs/scheduled-task/edit.svg',
  checkCircle: '/imgs/scheduled-task/check-circle.svg',
  close: '/imgs/scheduled-task/close.svg',
  upload: '/imgs/scheduled-task/upload.svg',
  help: '/imgs/scheduled-task/help.svg',
  emptyBox: '/imgs/scheduled-task/empty-box.png',
  emptyInbox: '/imgs/scheduled-task/empty-inbox.svg'
} as const;

/** `*label` — the required mark precedes the label (Figma: `*执行时区`). */
const SectionTitle = ({ title, required }: { title: string; required?: boolean }) => (
  <Text
    fontSize={'16px'}
    lineHeight={'24px'}
    fontWeight={500}
    color={'black'}
    letterSpacing={'0.15px'}
  >
    {required && (
      <Text as={'span'} color={C.error}>
        *
      </Text>
    )}
    {title}
  </Text>
);

/** Section block: 12px padding, bottom divider, content gap per section (12 / 13). */
const Section = ({
  title,
  required,
  gap,
  children
}: {
  title: string;
  required?: boolean;
  gap: string;
  children: React.ReactNode;
}) => (
  <Box
    p={'12px'}
    borderBottom={'1px solid'}
    borderBottomColor={C.outline}
    flexShrink={0}
    display={'flex'}
    flexDirection={'column'}
    gap={gap}
  >
    <SectionTitle title={title} required={required} />
    {children}
  </Box>
);

/** Label row (12/16 Medium) + 8px gap + control. `hint` is the red text right-aligned on the label row. */
const Field = ({
  id,
  label,
  required,
  hint,
  children
}: {
  id?: string;
  label: React.ReactNode;
  required?: boolean;
  hint?: string;
  children: React.ReactNode;
}) => (
  <Flex id={id} flexDirection={'column'} gap={'8px'} w={'100%'}>
    <Flex
      alignItems={'center'}
      justifyContent={'space-between'}
      fontSize={'12px'}
      lineHeight={'16px'}
      fontWeight={500}
      color={C.label}
      letterSpacing={'0.5px'}
    >
      <Text as={'span'} whiteSpace={'nowrap'}>
        {required && (
          <Text as={'span'} color={C.error}>
            *
          </Text>
        )}
        {label}
      </Text>
      {!!hint && (
        <Text as={'span'} color={C.error}>
          {hint}
        </Text>
      )}
    </Flex>
    {children}
  </Flex>
);

const TimeInput = ({
  id,
  value,
  withSeconds,
  invalid,
  onChange
}: {
  id: string;
  value: string;
  withSeconds?: boolean;
  invalid?: boolean;
  onChange: (v: string) => void;
}) => (
  <Input
    id={id}
    type={'time'}
    step={withSeconds ? 1 : 60}
    value={value}
    autoComplete={'off'}
    {...controlStyle}
    borderColor={invalid ? C.error : C.outline}
    boxShadow={invalid ? `0 0 0 2.4px ${C.errorRing}` : undefined}
    onChange={(e) => onChange(e.target.value)}
  />
);

type RuleEditorProps = {
  rule: AppScheduledTaskRuleType;
  onChange: (rule: AppScheduledTaskRuleType) => void;
  issues: ValidationIssue[];
  t: TFunction;
  cronGenerating?: boolean;
  onCronPromptChange?: (value: string) => void;
  onGenerateCron?: () => void;
};

const RuleEditor = ({
  rule,
  onChange,
  issues,
  t,
  cronGenerating,
  onCronPromptChange,
  onGenerateCron
}: RuleEditorProps) => {
  const ruleError = (suffix: string) => issues.find((i) => i.path === `rule.${suffix}`)?.message;

  const ruleTypes: Array<{ value: AppScheduledTaskRuleType['type']; label: string }> = [
    { value: 'daily', label: t('app:scheduled_task_rule_type_daily') },
    { value: 'weekly', label: t('app:scheduled_task_rule_type_weekly') },
    { value: 'interval', label: t('app:scheduled_task_rule_type_interval') },
    { value: 'once', label: t('app:scheduled_task_rule_type_once') },
    { value: 'cron', label: t('app:scheduled_task_rule_type_cron') }
  ];

  const switchType = (type: AppScheduledTaskRuleType['type']) => {
    // 设计稿 4.2.3: 切换规则类型只保留时区，不保留其他配置。
    const timezone = rule.timezone;
    switch (type) {
      case 'daily':
        onChange({ type: 'daily', timezone, time: '' });
        break;
      case 'weekly':
        onChange({ type: 'weekly', timezone, time: '', weekdays: [] });
        break;
      case 'interval':
        onChange({
          type: 'interval',
          timezone,
          intervalValue: 0,
          intervalUnit: 'hour'
        });
        break;
      case 'once':
        onChange({ type: 'once', timezone, runAt: '' });
        break;
      default:
        onChange({ type: 'cron', timezone, cronString: '', cronPrompt: '' });
    }
  };

  const timezoneLabel = t('app:scheduled_task_timezone');
  const timeLabel = t('app:scheduled_task_time');
  const isTimeOfDayRule = rule.type === 'daily' || rule.type === 'weekly';
  const timeInvalid = isTimeOfDayRule && !rule.time;
  const timeHint =
    ruleError('time') ?? (timeInvalid ? t('app:scheduled_task_time_unselected') : undefined);
  const intervalBound = rule.type === 'interval' ? INTERVAL_UNIT_BOUNDS[rule.intervalUnit] : 0;
  const intervalInvalid =
    rule.type === 'interval' &&
    (!Number.isInteger(rule.intervalValue) ||
      rule.intervalValue < 1 ||
      rule.intervalValue > intervalBound);
  const intervalHint =
    ruleError('intervalValue') ??
    (intervalInvalid ? t('app:scheduled_task_interval_unselected') : undefined);
  const cronEmpty = rule.type === 'cron' && rule.cronString.trim() === '';
  const cronHint =
    ruleError('cronString') ?? (cronEmpty ? t('app:scheduled_task_cron_empty_hint') : undefined);

  return (
    <>
      {/* 标签栏: 4 equal tabs, active = white card + check icon */}
      <Flex
        bg={C.surfaceLow}
        border={'1px solid'}
        borderColor={C.outline}
        borderRadius={'6px'}
        p={'4px'}
        gap={'8px'}
      >
        {ruleTypes.map((item) => {
          const active = rule.type === item.value;
          return (
            <Button
              key={item.value}
              flex={1}
              minW={0}
              h={'32px'}
              minH={'32px'}
              px={'12px'}
              py={'4px'}
              borderRadius={'4px'}
              variant={'unstyled'}
              gap={'4px'}
              fontSize={'12px'}
              lineHeight={'16px'}
              fontWeight={500}
              letterSpacing={'0.5px'}
              color={active ? C.primaryText : C.onSurfaceLow}
              bg={active ? 'white' : undefined}
              boxShadow={active ? '0 1px 1px #13336B1A, 0 0 0.5px #13336B26' : undefined}
              leftIcon={
                active ? (
                  <Image src={ICON.checkCircle} alt={''} width={16} height={16} />
                ) : undefined
              }
              onClick={() => {
                if (!active) switchType(item.value);
              }}
            >
              {item.label}
            </Button>
          );
        })}
      </Flex>

      <Grid templateColumns={'1fr 1fr'} gap={'13px'} w={'100%'}>
        {rule.type !== 'interval' && (
          <Field label={timezoneLabel} required>
            <Select
              w={'100%'}
              {...controlStyle}
              sx={{ paddingLeft: '12px' }}
              value={rule.timezone}
              onChange={(e) => onChange({ ...rule, timezone: e.target.value })}
            >
              {timezoneOptions(rule.timezone).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {(rule.type === 'daily' || rule.type === 'weekly') && (
          <Field label={timeLabel} required hint={timeHint}>
            <TimeInput
              id={'st-rule-time'}
              value={rule.time}
              invalid={!!timeHint}
              onChange={(v) => onChange({ ...rule, time: v })}
            />
          </Field>
        )}

        {rule.type === 'weekly' && (
          <Box gridColumn={'1 / -1'}>
            <Field id={'st-rule-weekdays'} label={t('app:scheduled_task_weekdays')} required>
              <Flex gap={'8px'} flexWrap={'wrap'}>
                {WEEKDAYS.map((day) => {
                  const active = rule.weekdays.includes(day);
                  return (
                    <Button
                      key={day}
                      size={'sm'}
                      h={'32px'}
                      minH={'32px'}
                      px={'12px'}
                      variant={active ? 'primary' : 'whiteBase'}
                      onClick={() =>
                        onChange({
                          ...rule,
                          weekdays: active
                            ? rule.weekdays.filter((d) => d !== day)
                            : [...rule.weekdays, day].sort((a, b) => a - b)
                        })
                      }
                    >
                      {getWeekdayLabels(t)[day]}
                    </Button>
                  );
                })}
              </Flex>
            </Field>
          </Box>
        )}

        {rule.type === 'interval' && (
          <Box gridColumn={'1 / -1'}>
            <Field label={t('app:scheduled_task_interval_label')} required hint={intervalHint}>
              <Flex gap={'12px'}>
                <Input
                  id={'st-rule-interval'}
                  type={'number'}
                  min={1}
                  flex={1}
                  placeholder={t('app:scheduled_task_interval_placeholder')}
                  {...controlStyle}
                  borderColor={intervalHint ? C.error : C.outline}
                  boxShadow={intervalHint ? `0 0 0 2.4px ${C.errorRing}` : undefined}
                  value={rule.intervalValue > 0 ? rule.intervalValue : ''}
                  onChange={(e) =>
                    onChange({ ...rule, intervalValue: Number(e.target.value) || 0 })
                  }
                />
                <Box w={'248px'}>
                  <Select
                    w={'100%'}
                    {...controlStyle}
                    sx={{ paddingLeft: '12px' }}
                    value={rule.intervalUnit}
                    onChange={(e) =>
                      onChange({
                        ...rule,
                        intervalUnit: e.target.value as 'minute' | 'hour' | 'day'
                      })
                    }
                  >
                    <option value={'minute'}>{t('app:scheduled_task_interval_unit_minute')}</option>
                    <option value={'hour'}>{t('app:scheduled_task_interval_unit_hour')}</option>
                    <option value={'day'}>{t('app:scheduled_task_interval_unit_day')}</option>
                  </Select>
                </Box>
              </Flex>
            </Field>
          </Box>
        )}

        {rule.type === 'once' && (
          <>
            <Field label={t('app:scheduled_task_start_date')} required>
              <Input
                id={'st-rule-run-date'}
                type={'date'}
                {...controlStyle}
                value={isoToDateStr(rule.runAt)}
                onChange={(e) => {
                  const next = combineDateTimeToIso(e.target.value, isoToTimeStr(rule.runAt));
                  onChange({ ...rule, runAt: next });
                }}
              />
            </Field>
            <Field label={timeLabel} required>
              <TimeInput
                id={'st-rule-run-at'}
                withSeconds
                value={isoToTimeStr(rule.runAt)}
                onChange={(v) => {
                  const next = combineDateTimeToIso(isoToDateStr(rule.runAt), v);
                  onChange({ ...rule, runAt: next });
                }}
              />
            </Field>
          </>
        )}

        {rule.type === 'cron' && (
          <Box gridColumn={'1 / -1'}>
            <Field
              label={
                <Flex as={'span'} display={'inline-flex'} alignItems={'center'} gap={'4px'}>
                  <Box as={'span'}>{t('app:scheduled_task_cron_label')}</Box>
                  <MyTooltip label={t('app:scheduled_task_cron_helper')}>
                    <Image src={ICON.help} alt={''} width={16} height={16} />
                  </MyTooltip>
                </Flex>
              }
              required
              hint={cronHint}
            >
              <Input
                id={'st-rule-cron'}
                {...controlStyle}
                borderColor={cronHint ? C.error : C.outline}
                boxShadow={cronHint ? `0 0 0 2.4px ${C.errorRing}` : undefined}
                value={rule.cronString}
                placeholder={t('app:scheduled_task_cron_placeholder')}
                onChange={(e) =>
                  onChange({ ...rule, cronString: e.target.value, cronPrompt: undefined })
                }
              />
            </Field>
            {onCronPromptChange && onGenerateCron && (
              <CronAssistInput
                value={rule.cronPrompt ?? ''}
                loading={cronGenerating ?? false}
                onChange={(v) => onCronPromptChange(v)}
                onSubmit={onGenerateCron}
              />
            )}
          </Box>
        )}
      </Grid>
    </>
  );
};

/** Cron AI 辅助输入框（Figma「自定义」辅助生成态：高 64、圆角 8，激活态彩色渐变描边，右下角发送按钮）。 */
const CronAssistInput = ({
  value,
  loading,
  onChange,
  onSubmit
}: {
  value: string;
  loading: boolean;
  onChange: (v: string) => void;
  onSubmit: () => void;
}) => {
  const { t } = useTranslation();
  const [focused, setFocused] = useState(false);
  const active = focused || value.trim().length > 0;
  const canSubmit = value.trim().length > 0 && !loading;

  return (
    <Box
      position={'relative'}
      p={'1px'}
      borderRadius={'9px'}
      background={
        active
          ? 'linear-gradient(90deg, #A78BFA 0%, #F472B6 33%, #60A5FA 66%, #34D399 100%)'
          : C.outline
      }
    >
      <Flex
        h={'62px'}
        px={'12px'}
        py={'8px'}
        borderRadius={'8px'}
        bg={'white'}
        alignItems={loading ? 'center' : 'flex-start'}
        gap={'8px'}
      >
        {loading && (
          <Spinner
            data-testid={'st-cron-loading'}
            flexShrink={0}
            thickness={'2px'}
            speed={'0.8s'}
            color={'myGray.500'}
            emptyColor={'myGray.100'}
            size={'sm'}
          />
        )}
        <Textarea
          id={'st-cron-prompt'}
          value={value}
          rows={2}
          variant={'unstyled'}
          resize={'none'}
          flex={'1 1 0'}
          minW={0}
          pr={'32px'}
          fontSize={'12px'}
          lineHeight={'16px'}
          color={C.label}
          placeholder={t('app:scheduled_task_cron_prompt_placeholder')}
          isDisabled={loading}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (canSubmit) onSubmit();
            }
          }}
        />
      </Flex>
      <Button
        position={'absolute'}
        right={'10px'}
        bottom={'10px'}
        w={'24px'}
        h={'24px'}
        minW={'24px'}
        minH={'24px'}
        p={0}
        borderRadius={'full'}
        variant={'unstyled'}
        display={'flex'}
        alignItems={'center'}
        justifyContent={'center'}
        fontSize={'16px'}
        lineHeight={'16px'}
        bg={canSubmit ? C.primary : '#F0F2F5'}
        color={canSubmit ? 'white' : '#8A95A7'}
        _hover={{ bg: canSubmit ? C.primary : '#F0F2F5' }}
        cursor={canSubmit ? 'pointer' : 'default'}
        aria-label={t('app:scheduled_task_cron_generate_label')}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (canSubmit) onSubmit();
        }}
      >
        ↑
      </Button>
    </Box>
  );
};

const ScheduledTaskModal = ({
  tasks: workingCopyTasks,
  onChangeTasks,
  appVariables,
  fileUploadEnabled,
  onClose
}: {
  /** 编辑器工作副本中的任务列表（Modal 只改工作副本，不做网络请求）。 */
  tasks: AppScheduledTaskType[];
  /** 提交新的工作副本任务列表。 */
  onChangeTasks: (tasks: ScheduledTaskClientItemType[]) => void;
  appVariables: VariableItemType[];
  fileUploadEnabled?: boolean;
  onClose: () => void;
}) => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { ConfirmModal, openConfirm } = useConfirm({
    content: t('app:scheduled_task_delete_confirm'),
    title: t('app:scheduled_task_delete_confirm_title')
  });

  const [tasks, setTasks] = useState<AppScheduledTaskType[]>(workingCopyTasks);
  const [selectedId, setSelectedId] = useState<string | null>(workingCopyTasks[0]?.id ?? null);
  /** 新任务未保存前处于「未设置」：草稿态，不走 toggle、不进工作副本。 */
  // Figma「配置面板：定时任务弹窗默认状态」：从未配置过定时任务的客户第一次打开时，
  // 直接展示「未命名任务」草稿表单供填写，而不是空态插图。
  const [draft, setDraft] = useState<AppScheduledTaskType | null>(() =>
    workingCopyTasks.length === 0
      ? {
          name: t('app:scheduled_task_unnamed'),
          enabled: false,
          rule: {
            type: 'daily',
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
            time: ''
          },
          globalVariables: [],
          presetText: '',
          files: []
        }
      : null
  );
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const [cronGenerating, setCronGenerating] = useState(false);
  const [editingName, setEditingName] = useState(workingCopyTasks.length === 0);
  /** Original snapshot of the selected task for dirty/cancel. */
  const [baseline, setBaseline] = useState<AppScheduledTaskType | null>(() =>
    workingCopyTasks[0] ? JSON.parse(JSON.stringify(workingCopyTasks[0])) : null
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  /** Saved baseline per task id (kept across selection switches); 用状态而非 ref 保存。 */
  const [baselines, setBaselines] = useState<Record<string, AppScheduledTaskType>>(() =>
    Object.fromEntries(workingCopyTasks.map((task) => [task.id!, JSON.parse(JSON.stringify(task))]))
  );

  const isDraftView = draft !== null && selectedId === null;
  const selectedTask = selectedId ? (tasks.find((task) => task.id === selectedId) ?? null) : null;
  const editing = isDraftView ? draft : selectedTask;
  const isCreating = isDraftView;

  const snapshot = useCallback(
    (task: AppScheduledTaskType | null): AppScheduledTaskType | null =>
      task ? JSON.parse(JSON.stringify(task)) : null,
    []
  );

  /** 本地编辑完成后整体提交回工作副本（每个动作即时生效，无网络请求）。 */
  const commitTasks = useCallback(
    (nextTasks: AppScheduledTaskType[]) => {
      setTasks(nextTasks);
      onChangeTasks(
        nextTasks.map((task) => ({
          id: task.id!,
          name: task.name,
          enabled: task.enabled,
          rule: task.rule,
          globalVariables: task.globalVariables,
          presetText: task.presetText,
          files: task.files ?? []
        }))
      );
    },
    [onChangeTasks]
  );

  const defaultTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';

  const addTask = () => {
    if (draft) return;
    if (tasks.length >= SCHEDULED_TASK_LIMIT) return;
    setIssues([]);
    setSelectedId(null);
    setBaseline(null);
    setEditingName(true);
    setDraft({
      name: t('app:scheduled_task_unnamed'),
      enabled: false,
      rule: {
        type: 'daily',
        timezone: defaultTimezone,
        time: ''
      },
      globalVariables: [],
      presetText: '',
      files: []
    });
  };

  const onSelectTask = (id: string) => {
    setIssues([]);
    setSelectedId(id);
    setEditingName(false);
    const task = tasks.find((item) => item.id === id) ?? null;
    const base = baselines[id] ?? snapshot(task);
    setBaseline(base);
  };

  const patchEditing = (patch: Partial<AppScheduledTaskType>) => {
    if (!editing) return;
    const next = { ...editing, ...patch };
    if (isDraftView) {
      setDraft(next);
    } else if (selectedTask) {
      setTasks((prev) => prev.map((task) => (task.id === selectedTask.id ? next : task)));
    }
  };
  const onPatchRule = (rule: AppScheduledTaskRuleType) => patchEditing({ rule });

  /** 聚焦第一个出错字段（模板约定，不弹 toast）。 */
  const showIssues = (nextIssues: ValidationIssue[]) => {
    setIssues(nextIssues);
    setTimeout(() => {
      const id = ISSUE_FIELD_IDS[nextIssues[0].path];
      if (id) document.getElementById(id)?.focus();
    }, 0);
  };

  /** 启用开关即时校验并直接提交工作副本；不合法时保持关闭并就地显示字段错误。 */
  const onToggleEnabled = (task: AppScheduledTaskType, enabled: boolean) => {
    if (enabled) {
      const normalized = normalizeForSave({ ...task, enabled: true }, appVariables);
      const nextIssues = validateTask(normalized, appVariables, t);
      if (nextIssues.length > 0) {
        showIssues(nextIssues);
        return;
      }
    }
    const updated = { ...task, enabled };
    commitTasks(tasks.map((item) => (item.id === task.id ? updated : item)));
    setBaselines((prev) => ({ ...prev, [task.id!]: JSON.parse(JSON.stringify(updated)) }));
    if (baseline?.id === task.id) {
      setBaseline(snapshot(updated));
    }
    setIssues([]);
  };

  const deleteDraft = () => {
    setDraft(null);
    setEditingName(false);
    setIssues([]);
    const first = tasks[0] ?? null;
    setSelectedId(first?.id ?? null);
    setBaseline(snapshot(first));
  };

  const onDeleteExisting = (task: AppScheduledTaskType) => {
    const rest = tasks.filter((item) => item.id !== task.id);
    commitTasks(rest);
    const first = rest[0] ?? null;
    setSelectedId(first?.id ?? null);
    setBaseline(snapshot(first));
    setIssues([]);
  };

  const dirty =
    !isCreating &&
    !!editing &&
    !!baseline &&
    normalizeForCompare(editing, appVariables) !== normalizeForCompare(baseline, appVariables);

  const draftValidationIssues = useMemo(() => {
    if (!isDraftView || !draft) return [];
    return validateTask(normalizeForSave(draft, appVariables), appVariables, t);
  }, [isDraftView, draft, appVariables, t]);

  const onSave = () => {
    if (!editing) return;
    const normalized = normalizeForSave(editing, appVariables);
    const nextIssues = validateTask(normalized, appVariables, t);
    if (nextIssues.length > 0) {
      // 校验不过不可保存；只聚焦第一个出错字段（模板约定，不弹 toast）。
      showIssues(nextIssues);
      return;
    }
    if (isDraftView) {
      const created: AppScheduledTaskType = { ...editing, id: createEntityId() };
      commitTasks([...tasks, created]);
      setBaselines((prev) => ({ ...prev, [created.id!]: JSON.parse(JSON.stringify(created)) }));
      setDraft(null);
      setEditingName(false);
      setSelectedId(created.id!);
      setBaseline(snapshot(created));
    } else if (selectedTask) {
      const fresh = { ...selectedTask, ...normalized };
      commitTasks(tasks.map((task) => (task.id === selectedTask.id ? fresh : task)));
      setBaselines((prev) => ({ ...prev, [selectedTask.id!]: JSON.parse(JSON.stringify(fresh)) }));
      setBaseline(snapshot(fresh));
    }
    setIssues([]);
  };

  const onCancelEdit = () => {
    setIssues([]);
    setEditingName(false);
    if (isCreating) {
      deleteDraft();
      return;
    }
    if (selectedTask && baseline) {
      setTasks((prev) => prev.map((task) => (task.id === selectedTask.id ? baseline : task)));
    }
  };

  /**
   * Figma: 「退出：可直接退出」。Closing only discards the edit that has not been committed
   * from this dialog yet; tasks already committed to the working copy are kept.
   */
  const onRequestClose = () => {
    setIssues([]);
    setEditingName(false);
    if (draft) {
      setDraft(null);
      const first = tasks[0] ?? null;
      setSelectedId(first?.id ?? null);
      setBaseline(snapshot(first));
    } else if (selectedTask && baseline) {
      setTasks((prev) => prev.map((task) => (task.id === selectedTask.id ? baseline : task)));
    }
    onClose();
  };

  const handleGenerateCron = async () => {
    if (!editing || editing.rule.type !== 'cron' || cronGenerating) return;
    const prompt = (editing.rule.cronPrompt ?? '').trim();
    if (!prompt) return;
    setCronGenerating(true);
    try {
      const res = await postGenerateCron({ prompt });
      if (editing.rule.type === 'cron') {
        patchEditing({ rule: { ...editing.rule, cronString: res.cron, cronPrompt: prompt } });
      }
    } catch (error) {
      toast({ status: 'error', title: getErrText(error) });
    } finally {
      setCronGenerating(false);
    }
  };

  const requestDelete = () => {
    if (!editing) return;
    if (isCreating) {
      deleteDraft();
      return;
    }
    if (selectedTask) {
      openConfirm({ onConfirm: () => onDeleteExisting(selectedTask) })();
    }
  };

  /**
   * Figma annotation (每天 10:00 摘要): 编辑过的任务校验不通过时，摘要仍显示当前正在执行的时间
   * （已保存的规则），直到编辑的校验通过才更新；新建任务没有已保存的规则，直接显示草稿。
   */
  const summaryRule = (() => {
    if (!editing) return null;
    if (!isCreating && baseline && validateRuleOnly(editing.rule, t).length > 0) {
      return baseline.rule;
    }
    return editing.rule;
  })();

  const summarySegments = (() => {
    if (!summaryRule) return [] as Array<{ text: string; error?: boolean }>;
    const rule = summaryRule;
    const tz = `${rule.timezone}，${formatOffset(rule.timezone)}`;
    const unset = t('app:scheduled_task_unset');
    const unselectedTime = t('app:scheduled_task_time_unselected');
    const weekdayLabels = getWeekdayLabels(t);
    const intervalUnitLabels = getIntervalUnitLabels(t);
    const text = (value: string, error?: boolean) => ({ text: value, error });

    if (rule.type === 'daily') {
      return [
        text(`${t('app:scheduled_task_every_day')} `),
        text(displayTime(rule.time) || unselectedTime, !rule.time),
        text(` （${tz}）`)
      ];
    }
    if (rule.type === 'weekly') {
      const days = rule.weekdays.length
        ? rule.weekdays
            .slice()
            .sort((a, b) => a - b)
            .map((d) => weekdayLabels[d])
            .join('、')
        : unset;
      return [
        text(`${t('app:scheduled_task_every_week')} `),
        text(days, rule.weekdays.length === 0),
        text(' '),
        text(displayTime(rule.time) || unselectedTime, !rule.time),
        text(` （${tz}）`)
      ];
    }
    if (rule.type === 'interval') {
      const bound = INTERVAL_UNIT_BOUNDS[rule.intervalUnit];
      const valid =
        Number.isInteger(rule.intervalValue) &&
        rule.intervalValue >= 1 &&
        rule.intervalValue <= bound;
      const unit = intervalUnitLabels[rule.intervalUnit];
      return [
        text(`${t('app:scheduled_task_every_interval')} · `),
        text(
          valid ? `${rule.intervalValue} ${unit}` : t('app:scheduled_task_interval_unselected'),
          !valid
        )
      ];
    }
    if (rule.type === 'once') {
      return [
        text(`${t('app:scheduled_task_rule_type_once')} `),
        text(
          rule.runAt ? `${isoToDateStr(rule.runAt)} ${isoToTimeStr(rule.runAt)}` : unset,
          !rule.runAt
        ),
        text(` （${tz}）`)
      ];
    }
    // Cron（自定义）：空 →「未设置」；格式错误 →「表达式无效」（Figma annotation）
    const cronValue = rule.cronString.trim();
    if (!cronValue) {
      return [text('Cron · '), text(unset, true)];
    }
    const fields = cronValue.split(/\s+/).filter(Boolean);
    if (fields.length !== 5 || !nextRunAt(rule)) {
      return [text('Cron · '), text(t('app:scheduled_task_cron_invalid_summary'), true)];
    }
    if (rule.cronPrompt && rule.cronPrompt.trim()) {
      return [text(rule.cronPrompt.trim())];
    }
    return [text('Cron · '), text(cronValue)];
  })();

  /** 红点：仅启用任务配置不完整时展示（必填字段缺失、引用已不存在的全局变量、必填变量为空）。 */
  const taskHasIssue = (task: AppScheduledTaskType) => {
    if (!task.enabled) return false;
    const structuralIssues = validateTask(normalizeForSave(task, appVariables), appVariables, t);
    const referencesMissingVariable = task.globalVariables.some(
      (item) => !appVariables.some((variable) => variable.key === item.key)
    );
    return structuralIssues.length > 0 || referencesMissingVariable;
  };

  const addFiles = (list: FileList | null) => {
    if (!editing || !list) return;
    const picked = [...list].map((f) => ({ name: f.name, size: f.size }));
    patchEditing({ files: [...(editing.files ?? []), ...picked].slice(0, 20) });
  };

  const saveDisabled = isCreating ? draftValidationIssues.length > 0 : !dirty;
  const cancelDisabled = isCreating ? false : !dirty;

  /** List row (Figma: 37px tall, 8px padding, selected = #F0F4FF + blue name). */
  const renderTaskRow = ({
    key,
    name,
    selected,
    invalid,
    toggle,
    onClick
  }: {
    key: string;
    name: string;
    selected: boolean;
    invalid: boolean;
    toggle?: React.ReactNode;
    onClick: () => void;
  }) => (
    <Flex
      key={key}
      position={'relative'}
      h={'37px'}
      px={'8px'}
      borderRadius={'8px'}
      bg={selected ? C.selectedBg : 'transparent'}
      alignItems={'center'}
      gap={'4px'}
      cursor={'pointer'}
      flexShrink={0}
      onClick={onClick}
    >
      <Box
        flex={'1 1 0'}
        minW={0}
        fontSize={'14px'}
        fontWeight={500}
        lineHeight={'21px'}
        color={selected ? C.primary : C.listText}
        overflow={'hidden'}
        whiteSpace={'nowrap'}
        textOverflow={'ellipsis'}
      >
        {name}
      </Box>
      {invalid && (
        <Box
          position={'absolute'}
          left={'80px'}
          top={'7px'}
          w={'8px'}
          h={'8px'}
          borderRadius={'24px'}
          bg={C.error}
        />
      )}
      {toggle && (
        <Box onClick={(e) => e.stopPropagation()} flexShrink={0}>
          {toggle}
        </Box>
      )}
    </Flex>
  );

  return (
    <MyModal
      isOpen
      onClose={onRequestClose}
      showCloseButton={false}
      w={'800px'}
      maxW={['90vw', '800px']}
      h={'737px'}
      maxH={'80vh'}
      overflow={'hidden'}
      padding={'32px'}
      borderRadius={'10px'}
      boxShadow={'0 4px 10px #13336B1A, 0 0 1px #13336B1A'}
    >
      {/* Title: 20/26 Medium + 14/20 hint, 8px gap */}
      <Flex alignItems={'center'} gap={'8px'} flexShrink={0} pr={'36px'}>
        <Text
          fontSize={'20px'}
          lineHeight={'26px'}
          fontWeight={500}
          color={'black'}
          letterSpacing={'0.15px'}
          whiteSpace={'nowrap'}
        >
          {t('app:scheduled_task_title')}
        </Text>
        <Text fontSize={'14px'} lineHeight={'20px'} color={C.onSurfaceLow} letterSpacing={'0.25px'}>
          {t('app:scheduled_task_publish_hint')}
        </Text>
      </Flex>

      {/* Body: 24px below the title, outlined container with 12px radius */}
      <Flex
        mt={'24px'}
        flex={'1 1 auto'}
        minH={0}
        minW={0}
        border={'1px solid'}
        borderColor={C.outline}
        borderRadius={'12px'}
        overflow={'hidden'}
      >
        {/* 左栏：任务列表 */}
        <Box
          w={'204px'}
          flexShrink={0}
          p={'12px'}
          bg={'white'}
          borderRight={'1px solid'}
          borderRightColor={C.outline}
          display={'flex'}
          flexDirection={'column'}
          gap={'4px'}
        >
          <Box
            h={'36px'}
            pl={'8px'}
            py={'8px'}
            display={'flex'}
            alignItems={'center'}
            justifyContent={'space-between'}
          >
            <Text
              fontSize={'14px'}
              lineHeight={'20px'}
              fontWeight={500}
              color={C.onSurface}
              letterSpacing={'0.1px'}
              whiteSpace={'nowrap'}
            >
              {t('app:scheduled_task_list')}
            </Text>
            <MyTooltip
              label={t('app:scheduled_task_limit_reached')}
              isDisabled={tasks.length < SCHEDULED_TASK_LIMIT}
            >
              <Box display={'inline-flex'}>
                <Button
                  variant={'unstyled'}
                  display={'flex'}
                  alignItems={'center'}
                  gap={'6px'}
                  px={'14px'}
                  py={'8px'}
                  h={'32px'}
                  minH={'32px'}
                  borderRadius={'6px'}
                  fontSize={'12px'}
                  lineHeight={'16px'}
                  fontWeight={500}
                  letterSpacing={'0.5px'}
                  color={
                    draft || tasks.length >= SCHEDULED_TASK_LIMIT
                      ? C.primaryDisabled
                      : C.primaryText
                  }
                  _disabled={{ opacity: 1 }}
                  isDisabled={!!draft || tasks.length >= SCHEDULED_TASK_LIMIT}
                  leftIcon={
                    <Image
                      src={ICON.add}
                      alt={''}
                      width={16}
                      height={16}
                      style={{ opacity: draft || tasks.length >= SCHEDULED_TASK_LIMIT ? 0.3 : 1 }}
                    />
                  }
                  onClick={addTask}
                >
                  {t('app:scheduled_task_new')}
                </Button>
              </Box>
            </MyTooltip>
          </Box>

          <Box
            flex={'1 1 0'}
            minH={0}
            overflowY={'auto'}
            display={'flex'}
            flexDirection={'column'}
            gap={'4px'}
          >
            {draft &&
              renderTaskRow({
                key: 'draft',
                name: draft.name,
                selected: isDraftView,
                invalid: true,
                toggle: <Switch size={'sm'} isChecked={false} isDisabled onChange={() => {}} />,
                onClick: () => {
                  setSelectedId(null);
                  setEditingName(true);
                  setIssues([]);
                }
              })}
            {tasks.map((task) =>
              renderTaskRow({
                key: task.id!,
                name: task.name,
                selected: task.id === selectedId,
                invalid: taskHasIssue(task),
                toggle: (
                  <Switch
                    size={'sm'}
                    isChecked={task.enabled}
                    onChange={(e) =>
                      onToggleEnabled(task, (e.currentTarget as HTMLInputElement).checked)
                    }
                  />
                ),
                onClick: () => onSelectTask(task.id!)
              })
            )}
          </Box>
        </Box>

        {/* 右栏：任务设置 */}
        <Box
          flex={'1 1 0'}
          minW={0}
          display={'flex'}
          flexDirection={'column'}
          overflowY={'auto'}
          bg={'white'}
        >
          {editing ? (
            <>
              {/* 标题行（冻结）：18/26 Medium + 编辑按钮 */}
              <Flex
                position={'sticky'}
                top={0}
                zIndex={1}
                bg={'white'}
                p={'12px'}
                gap={'8px'}
                alignItems={'center'}
                borderBottom={'1px solid'}
                borderBottomColor={C.outline}
              >
                <Flex alignItems={'center'} gap={'8px'} flex={1} minW={0}>
                  {editingName ? (
                    <Input
                      id={'st-title-input'}
                      ref={titleInputRef}
                      autoFocus
                      variant={'unstyled'}
                      fontSize={'18px'}
                      lineHeight={'26px'}
                      fontWeight={500}
                      color={'black'}
                      h={'26px'}
                      p={0}
                      value={editing.name}
                      placeholder={t('app:scheduled_task_name_placeholder')}
                      onChange={(e) => patchEditing({ name: e.target.value })}
                      onBlur={() => setEditingName(false)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') setEditingName(false);
                      }}
                    />
                  ) : (
                    <Text
                      fontSize={'18px'}
                      lineHeight={'26px'}
                      fontWeight={500}
                      color={'black'}
                      noOfLines={1}
                    >
                      {editing.name}
                    </Text>
                  )}
                  {!editingName && (
                    <Button
                      variant={'unstyled'}
                      display={'flex'}
                      alignItems={'center'}
                      p={'4px'}
                      h={'auto'}
                      minW={0}
                      borderRadius={'6px'}
                      aria-label={t('app:scheduled_task_name_placeholder')}
                      onClick={() => setEditingName(true)}
                    >
                      <Image src={ICON.edit} alt={''} width={16} height={16} />
                    </Button>
                  )}
                </Flex>
                {!isCreating && (
                  <MyIconButton
                    icon={'delete'}
                    color={'red.400'}
                    hoverColor={'red.600'}
                    onClick={requestDelete}
                  />
                )}
              </Flex>

              {/* 执行计划 */}
              <Section title={t('app:scheduled_task_rule_label')} required gap={'12px'}>
                {/* 摘要段落必须内联在一个块级元素里：flex 子项会裁掉段间空格（「每天 未选时间」）。 */}
                <Text
                  fontSize={'16px'}
                  lineHeight={'24px'}
                  letterSpacing={'0.5px'}
                  whiteSpace={'nowrap'}
                >
                  {summarySegments.map((segment, index) => (
                    <Text key={index} as={'span'} color={segment.error ? C.error : C.onSurface}>
                      {segment.text}
                    </Text>
                  ))}
                </Text>
                <RuleEditor
                  rule={editing.rule}
                  onChange={(rule) => patchEditing({ rule })}
                  issues={issues}
                  t={t}
                  cronGenerating={cronGenerating}
                  onCronPromptChange={(value) => {
                    if (editing.rule.type === 'cron') {
                      onPatchRule({ ...editing.rule, cronPrompt: value });
                    }
                  }}
                  onGenerateCron={handleGenerateCron}
                />
              </Section>

              {/* 全局变量 */}
              {appVariables.length > 0 && (
                <Section title={t('app:scheduled_task_global_vars')} gap={'13px'}>
                  {/* Figma：全局变量字段之间也是 13px（不是嵌套 Flex 的 16px）。 */}
                  <Flex flexDirection={'column'} gap={'13px'}>
                    {appVariables.map((variable) => {
                      const bound = editing.globalVariables.find((v) => v.key === variable.key);
                      const value = bound?.value ?? String(variable.defaultValue ?? '');
                      const varError =
                        variable.required && String(value).trim() === ''
                          ? issues.find((i) => i.path === 'globalVariables')?.message
                          : undefined;
                      return (
                        <Field
                          key={variable.key}
                          label={variable.label || variable.key}
                          required={variable.required}
                          hint={varError}
                        >
                          <Input
                            id={`st-globalVariables-${variable.key}`}
                            type={
                              variable.type === VariableInputEnum.numberInput ? 'number' : 'text'
                            }
                            {...controlStyle}
                            borderColor={varError ? C.error : C.outline}
                            value={value}
                            placeholder={t('app:scheduled_task_input_placeholder')}
                            onChange={(e) => {
                              const exists = editing.globalVariables.some(
                                (v) => v.key === variable.key
                              );
                              const nextList = exists
                                ? editing.globalVariables.map((v) =>
                                    v.key === variable.key ? { ...v, value: e.target.value } : v
                                  )
                                : [
                                    ...editing.globalVariables,
                                    { key: variable.key, value: e.target.value }
                                  ];
                              patchEditing({ globalVariables: nextList });
                            }}
                          />
                        </Field>
                      );
                    })}
                  </Flex>
                </Section>
              )}

              {/* 预设输入 */}
              <Section title={t('app:scheduled_task_preset_input')} gap={'13px'}>
                <Field label={t('app:scheduled_task_text_input')}>
                  <Textarea
                    id={'st-presetText'}
                    h={'108px'}
                    borderRadius={'8px'}
                    borderColor={C.outline}
                    px={'12px'}
                    py={'8px'}
                    fontSize={'14px'}
                    lineHeight={'20px'}
                    value={editing.presetText}
                    placeholder={t('app:scheduled_task_preset_placeholder')}
                    onChange={(e) => patchEditing({ presetText: e.target.value })}
                  />
                </Field>

                {fileUploadEnabled && (
                  <>
                    <input
                      ref={fileInputRef}
                      type={'file'}
                      multiple
                      hidden
                      onChange={(e) => {
                        addFiles(e.target.files);
                        e.target.value = '';
                      }}
                    />
                    {(editing.files ?? []).length > 0 && (
                      <Flex gap={2} flexWrap={'wrap'}>
                        {(editing.files ?? []).map((file, index) => (
                          <Flex
                            key={`${file.name}-${index}`}
                            alignItems={'center'}
                            px={2}
                            py={1}
                            bg={'myGray.50'}
                            border={'1px solid'}
                            borderColor={C.outline}
                            borderRadius={'6px'}
                            fontSize={'xs'}
                            color={'myGray.700'}
                          >
                            <Text mr={1} maxW={'220px'} noOfLines={1}>
                              {file.name}
                            </Text>
                            <MyIconButton
                              icon={'common/closeLight'}
                              size={'12px'}
                              onClick={() =>
                                patchEditing({
                                  files: (editing.files ?? []).filter((_, i) => i !== index)
                                })
                              }
                            />
                          </Flex>
                        ))}
                      </Flex>
                    )}
                    <Field label={t('app:scheduled_task_file_upload')}>
                      <Button
                        variant={'unstyled'}
                        w={'100%'}
                        h={'108px'}
                        display={'flex'}
                        flexDirection={'column'}
                        alignItems={'center'}
                        justifyContent={'center'}
                        gap={'8px'}
                        border={'1.5px dashed'}
                        borderColor={C.uploadOutline}
                        borderRadius={'8px'}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <Image src={ICON.upload} alt={''} width={32} height={32} />
                        <Text
                          fontSize={'14px'}
                          lineHeight={'20px'}
                          fontWeight={500}
                          color={C.onSurface}
                          letterSpacing={'0.1px'}
                        >
                          {t('app:scheduled_task_upload')}
                        </Text>
                      </Button>
                    </Field>
                  </>
                )}
              </Section>
            </>
          ) : (
            /* 默认态（未配置任务）：右侧居中插图 + 文案 */
            <Flex flex={'1'} alignItems={'center'} justifyContent={'center'}>
              <Flex flexDirection={'column'} alignItems={'center'} flexShrink={0}>
                <Box w={'80px'} h={'80px'} position={'relative'}>
                  <Image src={ICON.emptyBox} alt={''} width={80} height={80} />
                  <Image
                    src={ICON.emptyInbox}
                    alt={''}
                    width={48}
                    height={48}
                    style={{ position: 'absolute', left: '16px', top: '14px' }}
                  />
                </Box>
                <Text
                  mt={'25px'}
                  fontSize={'14px'}
                  lineHeight={'20px'}
                  fontWeight={500}
                  color={C.onSurfaceLow}
                  letterSpacing={'0.1px'}
                  whiteSpace={'nowrap'}
                >
                  {t('app:scheduled_task_empty_new')}
                </Text>
              </Flex>
            </Flex>
          )}
        </Box>
      </Flex>

      {/* 底栏：取消 / 保存(创建) */}
      <Flex justifyContent={'flex-end'} gap={2} pt={'24px'} flexShrink={0}>
        <Button variant={'whiteBase'} isDisabled={cancelDisabled} onClick={onCancelEdit}>
          {t('common:Cancel')}
        </Button>
        <Button variant={'primary'} isDisabled={saveDisabled} onClick={onSave}>
          {isCreating ? t('app:scheduled_task_create') : t('app:scheduled_task_save')}
        </Button>
      </Flex>

      <ConfirmModal />

      {/* 关闭：36×36，右上角 8px，图标 20 */}
      <Flex
        position={'absolute'}
        top={'8px'}
        right={'8px'}
        w={'36px'}
        h={'36px'}
        p={'4px'}
        borderRadius={'4px'}
        alignItems={'center'}
        justifyContent={'center'}
        cursor={'pointer'}
        onClick={onRequestClose}
      >
        <Image src={ICON.close} alt={''} width={20} height={20} />
      </Flex>
    </MyModal>
  );
};

export default ScheduledTaskModal;
