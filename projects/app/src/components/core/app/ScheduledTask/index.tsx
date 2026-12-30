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

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { timeZoneList } from '@fastgpt/global/common/time/timezone';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import MyModal from '@fastgpt/web/components/common/MyModal';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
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
  'rule.cronString': 'st-rule-cron'
};

const pad2 = (n: number) => String(n).padStart(2, '0');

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

/** 输入框内的时间文案：补零到 HH:MM（与浏览器原生 time input 展示一致）。 */
const displayTimeFull = (time: string) => {
  const parts = time.split(':');
  if (parts.length < 2) return '';
  const [h, m] = parts;
  if (!/^\d{1,2}$/.test(h) || !/^\d{2}$/.test(m)) return '';
  return `${pad2(Number(h))}:${m}${parts[2] ? `:${parts[2]}` : ''}`;
};

/** Client mirror of backend validateScheduledRule — 即时校验, same semantics. */
const validateRuleOnly = (rule: AppScheduledTaskRuleType, t: TFunction): ValidationIssue[] => {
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
  t: TFunction
): ValidationIssue[] => {
  const issues = validateRuleOnly(task.rule, t);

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

/**
 * Select 专用视觉规格。Chakra Select 的外层 `.chakra-select__wrapper` 会吞掉传入的 px/py，
 * 造成控件被二次内缩 24px、并因 inline-block 基线对齐与同列 input 顶边错位 8px；
 * 因此 Select 不再复用 controlStyle 的 px/py，尺寸由 SelectControl 统一锁死。
 */
const selectControlStyle = {
  h: '32px',
  borderRadius: '6px',
  borderColor: C.outline,
  fontSize: '12px',
  lineHeight: '16px',
  fontWeight: 400,
  color: C.label
} as const;

const ICON = {
  add: '/imgs/scheduled-task/add.svg',
  edit: '/imgs/scheduled-task/edit.svg',
  check: '/imgs/scheduled-task/check.svg',
  checkCircle: '/imgs/scheduled-task/check-circle.svg',
  clock: '/imgs/scheduled-task/clock.svg',
  close: '/imgs/scheduled-task/close.svg',
  chevronDown: '/imgs/scheduled-task/chevron-down.svg',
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
  gridColumn,
  children
}: {
  id?: string;
  label: React.ReactNode;
  required?: boolean;
  hint?: string;
  /** 跨列占位（Figma：cron 的执行时区、按周的重复日期都是整行通栏）。 */
  gridColumn?: string;
  children: React.ReactNode;
}) => (
  <Flex id={id} flexDirection={'column'} gap={'8px'} w={'100%'} gridColumn={gridColumn}>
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
        <MyTooltip label={hint} showOnlyWhenOverflow>
          <Text
            as={'span'}
            color={C.error}
            maxWidth={'70%'}
            whiteSpace={'nowrap'}
            overflow={'hidden'}
            textOverflow={'ellipsis'}
          >
            {hint}
          </Text>
        </MyTooltip>
      )}
    </Flex>
    {children}
  </Flex>
);

/**
 * 时间选择器弹层（原型「时/分两列」）：弹层 190 宽；时列 24 项、分列 60 项。
 * 每列渲染 3 段（原型 timeColumnOptions），滚到首尾时整段回中，形成连续滚动。
 */
const TIME_PICKER = {
  popoverWidth: '190px',
  popoverBorder: '#DCE3EC',
  popoverRadius: '8px',
  popoverShadow: '0 16px 36px rgba(31, 43, 61, 0.18)',
  popoverPadding: '8px',
  labelColor: '#8B97A8',
  labelSize: '10px',
  columnHeight: '184px',
  columnBorder: '#EDF0F4',
  columnRadius: '6px',
  columnPadding: '4px',
  optionHeight: '30px',
  optionRadius: '5px',
  optionColor: '#344258',
  optionSize: '12px',
  hoverBg: '#F2F6FF'
} as const;

/** 时/分单列：打开后把待选值滚到中间段并居中（原型 centerTimeColumn）。 */
const TimePickerColumn = ({
  count,
  centerValue,
  activeValue,
  onSelect
}: {
  count: number;
  centerValue: string;
  activeValue: string | null;
  onSelect: (value: string) => void;
}) => {
  const columnRef = useRef<HTMLDivElement>(null);
  const options = useMemo(
    () =>
      Array.from({ length: count * 3 }, (_, index) => ({
        value: String(index % count).padStart(2, '0'),
        key: 't' + index
      })),
    [count]
  );

  useEffect(() => {
    const column = columnRef.current;
    if (!column) return;
    const center = () => {
      const target = column.children[count + Number(centerValue)] as HTMLElement | undefined;
      if (!target) return;
      column.scrollTop = target.offsetTop - (column.clientHeight - target.offsetHeight) / 2;
    };
    center();
    const raf = requestAnimationFrame(center);
    return () => cancelAnimationFrame(raf);
  }, [count, centerValue]);

  // 滚到首尾时整段回中（原型 recenterTimeColumn）
  const handleScroll = useCallback(() => {
    const column = columnRef.current;
    if (!column) return;
    const option = column.firstElementChild as HTMLElement | null;
    if (!option) return;
    const sectionHeight = option.offsetHeight * count;
    if (!sectionHeight) return;
    if (column.scrollTop < sectionHeight * 0.45) {
      column.scrollTop += sectionHeight;
    } else if (column.scrollTop > sectionHeight * 1.55) {
      column.scrollTop -= sectionHeight;
    }
  }, [count]);

  return (
    <Box
      ref={columnRef}
      onScroll={handleScroll}
      position={'relative'}
      h={TIME_PICKER.columnHeight}
      overflowY={'auto'}
      border={'1px solid'}
      borderColor={TIME_PICKER.columnBorder}
      borderRadius={TIME_PICKER.columnRadius}
      p={TIME_PICKER.columnPadding}
      sx={{
        scrollbarWidth: 'none',
        '&::-webkit-scrollbar': { display: 'none' }
      }}
    >
      {options.map((option) => {
        const active = activeValue === option.value;
        return (
          <Box
            as={'button'}
            type={'button'}
            key={option.key}
            onClick={() => onSelect(option.value)}
            w={'100%'}
            h={TIME_PICKER.optionHeight}
            p={0}
            border={'none'}
            borderRadius={TIME_PICKER.optionRadius}
            bg={active ? C.primary : 'transparent'}
            color={active ? 'white' : TIME_PICKER.optionColor}
            fontSize={TIME_PICKER.optionSize}
            fontWeight={active ? 600 : 400}
            display={'grid'}
            placeItems={'center'}
            cursor={'pointer'}
            _hover={{
              bg: active ? C.primary : TIME_PICKER.hoverBg,
              color: active ? 'white' : C.primary
            }}
          >
            {option.value}
          </Box>
        );
      })}
    </Box>
  );
};

/**
 * 执行时间控件（Figma：占位符「请选择执行时间」+ 右侧时钟图标）。
 * 取值改为原型那套「时/分两列」弹层：时、分都点过才写回（原型 applyTimeField 规则），
 * 没选过值时只定位到 09:00，不预选、不写值。
 */
const TimeInput = ({
  id,
  value,
  invalid,
  onChange
}: {
  id: string;
  value: string;
  invalid?: boolean;
  onChange: (v: string) => void;
}) => {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [pending, setPending] = useState({ hour: '09', minute: '00' });
  const [selected, setSelected] = useState<{ hour: string | null; minute: string | null }>({
    hour: null,
    minute: null
  });

  // 打开时按当前值定位；没有值时停在 09:00 且不预选（原型 openTimePicker）
  const handleOpen = () => {
    const [h, m] = value ? value.split(':') : [];
    const hour = h && /^\d{1,2}$/.test(h) ? pad2(Number(h)) : '09';
    const minute = m && /^\d{2}$/.test(m) ? m : '00';
    setPending({ hour, minute });
    setSelected(value ? { hour, minute } : { hour: null, minute: null });
    setIsOpen(true);
  };

  const handleSelect = (kind: 'hour' | 'minute', next: string) => {
    const nextSelected = { ...selected, [kind]: next };
    setPending((prev) => ({ ...prev, [kind]: next }));
    setSelected(nextSelected);
    // 原型：时、分都选中后才写回
    if (nextSelected.hour && nextSelected.minute) {
      onChange(nextSelected.hour + ':' + nextSelected.minute);
    }
  };

  return (
    <MyPopover
      isOpen={isOpen}
      onOpenFunc={handleOpen}
      onCloseFunc={() => setIsOpen(false)}
      placement={'bottom-start'}
      offset={[0, 6]}
      hasArrow={false}
      zIndex={1500}
      w={TIME_PICKER.popoverWidth}
      minW={TIME_PICKER.popoverWidth}
      maxW={TIME_PICKER.popoverWidth}
      p={TIME_PICKER.popoverPadding}
      border={'1px solid'}
      borderColor={TIME_PICKER.popoverBorder}
      borderRadius={TIME_PICKER.popoverRadius}
      boxShadow={TIME_PICKER.popoverShadow}
      Trigger={
        <Box position={'relative'} w={'100%'} cursor={'pointer'}>
          <Input
            id={id}
            type={'text'}
            readOnly
            value={value ? displayTimeFull(value) : ''}
            placeholder={t('app:scheduled_task_time_placeholder')}
            autoComplete={'off'}
            {...controlStyle}
            pr={'36px'}
            borderColor={invalid ? C.error : C.outline}
            boxShadow={invalid ? `0 0 0 2.4px ${C.errorRing}` : undefined}
            pointerEvents={'none'}
          />
          <Box
            position={'absolute'}
            right={'8px'}
            top={'50%'}
            transform={'translateY(-50%)'}
            pointerEvents={'none'}
          >
            <Image src={ICON.clock} alt={''} width={16} height={16} />
          </Box>
        </Box>
      }
    >
      {() => (
        <Box>
          <Grid
            templateColumns={'1fr 1fr'}
            gap={'6px'}
            mx={'2px'}
            mb={'5px'}
            color={TIME_PICKER.labelColor}
            fontSize={TIME_PICKER.labelSize}
            textAlign={'center'}
          >
            <Text>{t('app:scheduled_task_hour_label')}</Text>
            <Text>{t('app:scheduled_task_minute_label')}</Text>
          </Grid>
          <Grid templateColumns={'1fr 1fr'} gap={'6px'}>
            <TimePickerColumn
              count={24}
              centerValue={pending.hour}
              activeValue={selected.hour}
              onSelect={(v) => handleSelect('hour', v)}
            />
            <TimePickerColumn
              count={60}
              centerValue={pending.minute}
              activeValue={selected.minute}
              onSelect={(v) => handleSelect('minute', v)}
            />
          </Grid>
        </Box>
      )}
    </MyPopover>
  );
};

/**
 * 下拉控件外层：把 Chakra Select 的 wrapper 归零化（去 padding、锁高 32px），
 * 使 select 与同列 input 等宽等高、顶边齐平（Figma 字段列内控件占满列宽、顶边对齐）。
 */
const SelectControl = ({
  value,
  onChange,
  children
}: {
  value: string;
  onChange: (v: string) => void;
  children: React.ReactNode;
}) => (
  <Box
    position={'relative'}
    w={'100%'}
    sx={{
      '& .chakra-select__wrapper': { padding: '0px', height: '32px', width: '100%' },
      '& .chakra-select': {
        height: '32px',
        width: '100%',
        display: 'block',
        lineHeight: '16px',
        borderRadius: '6px',
        border: '1px solid',
        borderColor: C.outline,
        fontSize: '12px',
        fontWeight: 400,
        color: C.label,
        paddingLeft: '12px',
        paddingRight: '32px',
        background: 'transparent'
      },
      // 用设计稿的下拉箭头替换 Chakra 默认箭头（位置/尺寸按设计稿）
      '& .chakra-select__icon': { display: 'none' }
    }}
  >
    <Select {...selectControlStyle} value={value} onChange={(e) => onChange(e.target.value)}>
      {children}
    </Select>
    <Box
      position={'absolute'}
      right={'12px'}
      top={'50%'}
      transform={'translateY(-50%)'}
      pointerEvents={'none'}
    >
      <Image src={ICON.chevronDown} alt={''} width={16} height={16} />
    </Box>
  </Box>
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
  /** 默认时区：浏览器时区，取不到时回落 Asia/Shanghai（与新建草稿一致）。 */
  const defaultTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const ruleError = (suffix: string) => issues.find((i) => i.path === `rule.${suffix}`)?.message;

  const ruleTypes: Array<{ value: AppScheduledTaskRuleType['type']; label: string }> = [
    { value: 'daily', label: t('app:scheduled_task_rule_type_daily') },
    { value: 'weekly', label: t('app:scheduled_task_rule_type_weekly') },
    { value: 'interval', label: t('app:scheduled_task_rule_type_interval') },
    { value: 'cron', label: t('app:scheduled_task_rule_type_cron') }
  ];

  const switchType = (type: AppScheduledTaskRuleType['type']) => {
    // 设计稿 4.2.3: 切换规则类型只保留时区，不保留其他配置。
    // 间隔页签没有时区字段（Figma 间隔组件只有「每隔」一行），空时区在这里补成默认时区，
    // 否则发布校验「请选择执行时区」会失败而用户无从修改。
    const timezone = rule.timezone.trim() ? rule.timezone : defaultTimezone;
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
  const weekdaysInvalid = rule.type === 'weekly' && rule.weekdays.length === 0;
  const weekdaysHint =
    ruleError('weekdays') ??
    (weekdaysInvalid ? t('app:scheduled_task_weekdays_unselected') : undefined);
  const cronEmpty = rule.type === 'cron' && rule.cronString.trim() === '';
  const cronHint =
    ruleError('cronString') ?? (cronEmpty ? t('app:scheduled_task_cron_empty_hint') : undefined);

  /**
   * 执行时区字段（设计稿「通用配置：执行时区」，对所有规则类型生效）。
   * cron 组件里它独占一整行，其余类型占半列；间隔规则按飞书文档单列整行。
   */
  const renderTimezoneField = (gridColumn?: string) => (
    <Field label={timezoneLabel} required gridColumn={gridColumn}>
      <SelectControl
        value={rule.timezone}
        onChange={(timezone) => {
          onChange({ ...rule, timezone });
        }}
      >
        {timezoneOptions(rule.timezone).map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </SelectControl>
    </Field>
  );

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
        alignItems={'center'}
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
              gap={active ? '4px' : '10px'}
              fontSize={'12px'}
              lineHeight={'16px'}
              fontWeight={500}
              letterSpacing={'0.5px'}
              color={active ? C.primaryText : C.onSurfaceLow}
              bg={active ? 'white' : undefined}
              boxShadow={active ? '0 1px 1px #13336B1A, 0 0 0.5px #13336B26' : undefined}
              // Figma 选中标签：icon 与文字同为 flex item、垂直居中，间距 4px
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                '& .chakra-button__icon': { marginInlineStart: '0px', marginInlineEnd: '0px' }
              }}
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
        {/* Figma「按周」组件：重复日期是整行通栏的复选框组，排在执行时区/执行时间之前。 */}
        {rule.type === 'weekly' && (
          <Box gridColumn={'1 / -1'}>
            <Field
              id={'st-rule-weekdays'}
              label={t('app:scheduled_task_weekdays')}
              required
              hint={weekdaysHint}
            >
              <Flex
                h={'40px'}
                px={'12px'}
                alignItems={'center'}
                justifyContent={'space-between'}
                bg={C.surfaceLow}
                border={'1px solid'}
                borderColor={weekdaysInvalid ? C.error : C.outline}
                borderRadius={'4px'}
              >
                {WEEKDAYS.map((day) => {
                  const active = rule.weekdays.includes(day);
                  return (
                    <Flex
                      key={day}
                      alignItems={'center'}
                      gap={'8px'}
                      cursor={'pointer'}
                      onClick={() =>
                        onChange({
                          ...rule,
                          weekdays: active
                            ? rule.weekdays.filter((d) => d !== day)
                            : [...rule.weekdays, day].sort((a, b) => a - b)
                        })
                      }
                    >
                      <Box
                        w={'16px'}
                        h={'16px'}
                        borderRadius={'4px'}
                        border={'1px solid'}
                        borderColor={active ? C.primary : C.outline}
                        bg={active ? C.primary : 'white'}
                        display={'flex'}
                        alignItems={'center'}
                        justifyContent={'center'}
                        flexShrink={0}
                      >
                        {active && <Image src={ICON.check} alt={''} width={12} height={12} />}
                      </Box>
                      <Text fontSize={'12px'} lineHeight={'16px'} color={C.label}>
                        {getWeekdayLabels(t)[day]}
                      </Text>
                    </Flex>
                  );
                })}
              </Flex>
            </Field>
          </Box>
        )}

        {rule.type !== 'interval' &&
          rule.type !== 'cron' &&
          // Figma 按天/按周：执行时区占半列（左），执行时间在右列。
          renderTimezoneField()}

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

        {rule.type === 'interval' && (
          <Box gridColumn={'1 / -1'}>
            <Field label={t('app:scheduled_task_interval_label')} required hint={intervalHint}>
              {/* Figma 间隔字段行：两个控件等宽（内容宽 508 时各 247.5），间距 13px（EL-9792b3d4）。 */}
              <Flex gap={'13px'}>
                <Box flex={'1'} minW={0}>
                  <Input
                    id={'st-rule-interval'}
                    type={'number'}
                    min={1}
                    w={'100%'}
                    minW={0}
                    placeholder={t('app:scheduled_task_interval_placeholder')}
                    {...controlStyle}
                    borderColor={intervalHint ? C.error : C.outline}
                    boxShadow={intervalHint ? `0 0 0 2.4px ${C.errorRing}` : undefined}
                    value={rule.intervalValue > 0 ? rule.intervalValue : ''}
                    onChange={(e) =>
                      onChange({ ...rule, intervalValue: Number(e.target.value) || 0 })
                    }
                  />
                </Box>
                <Box flex={'1'} minW={0}>
                  <SelectControl
                    value={rule.intervalUnit}
                    onChange={(unit) =>
                      onChange({
                        ...rule,
                        intervalUnit: unit as 'minute' | 'hour' | 'day'
                      })
                    }
                  >
                    <option value={'minute'}>{t('app:scheduled_task_interval_unit_minute')}</option>
                    <option value={'hour'}>{t('app:scheduled_task_interval_unit_hour')}</option>
                    <option value={'day'}>{t('app:scheduled_task_interval_unit_day')}</option>
                  </SelectControl>
                </Box>
              </Flex>
            </Field>
          </Box>
        )}

        {rule.type === 'cron' && (
          // Figma Cron 组件：执行时区与 Cron 表达式并排两列，AI 辅助框在下方整行。
          // 两列之间的列间距未取到（Figma 接口限流，截图只能确认结构），暂取 12px。
          <Box gridColumn={'1 / -1'} display={'flex'} flexDirection={'column'} gap={'12px'}>
            <Box display={'grid'} gridTemplateColumns={'1fr 1fr'} gap={'12px'} w={'100%'}>
              {renderTimezoneField()}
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
            </Box>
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

/** Cron AI 辅助输入框（Figma Cron 页签的辅助生成态：高 64、圆角 8，激活态彩色渐变描边，右下角发送按钮）。 */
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
      borderRadius={'6px'}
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
        borderRadius={'5px'}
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
    title: t('app:scheduled_task_delete_confirm_title')
  });

  const [tasks, setTasks] = useState<AppScheduledTaskType[]>(workingCopyTasks);
  const [selectedId, setSelectedId] = useState<string | null>(workingCopyTasks[0]?.id ?? null);
  /** 新任务未保存前处于「未设置」：草稿态，不走 toggle、不进工作副本。默认开启：设计稿创建中/已创建两帧的开关都是开启态。 */
  // Figma「配置面板：定时任务弹窗默认状态」：从未配置过定时任务的客户第一次打开时，
  // 直接展示「未命名任务」草稿表单供填写，而不是空态插图。
  const [draft, setDraft] = useState<AppScheduledTaskType | null>(() =>
    workingCopyTasks.length === 0
      ? {
          name: t('app:scheduled_task_unnamed'),
          enabled: true,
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
  /** 撤销编辑后自增，用于让规则编辑器重挂载、丢弃一次性规则里的本地草稿。 */
  const [ruleEpoch, setRuleEpoch] = useState(0);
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
      enabled: true,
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
      commitTasks([created, ...tasks]);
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
    setRuleEpoch((epoch) => epoch + 1);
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
      openConfirm({
        customContent: t('app:scheduled_task_delete_confirm', { name: selectedTask.name }),
        onConfirm: () => onDeleteExisting(selectedTask)
      })();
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
    const unset = t('app:scheduled_task_unset');
    const weekdayLabels = getWeekdayLabels(t);
    const intervalUnitLabels = getIntervalUnitLabels(t);
    const text = (value: string, error?: boolean) => ({ text: value, error });
    /** 分隔符：Figma 摘要统一用「·」（实测「每天 · 9:00」「每周 · 周二、周三 · 9:00」）。 */
    const SEP = ' · ';

    if (rule.type === 'daily') {
      // Figma 2:73149「每天 · 9:00」/ 2:73175「每天 · 未选时间」（未选时间为红）。
      return [
        text(`${t('app:scheduled_task_every_day')}${SEP}`),
        text(
          rule.time ? displayTime(rule.time) : t('app:scheduled_task_time_unselected'),
          !rule.time
        )
      ];
    }
    if (rule.type === 'weekly') {
      const days = rule.weekdays.length
        ? rule.weekdays
            .slice()
            .sort((a, b) => a - b)
            .map((d) => weekdayLabels[d])
            .join('、')
        : '';
      // Figma 2:73203「每周 · 周二、周三 · 9:00」/ 2:73248「每周 · 未选日期 · 未选时间」。
      if (!days || !rule.time) {
        return [
          text(`${t('app:scheduled_task_every_week')}${SEP}`),
          text(days || t('app:scheduled_task_weekdays_unselected'), !days),
          text(SEP),
          text(
            rule.time ? displayTime(rule.time) : t('app:scheduled_task_time_unselected'),
            !rule.time
          )
        ];
      }
      return [
        text(`${t('app:scheduled_task_every_week')}${SEP}`),
        text(days),
        text(SEP),
        text(displayTime(rule.time))
      ];
    }
    if (rule.type === 'interval') {
      const bound = INTERVAL_UNIT_BOUNDS[rule.intervalUnit];
      const valid =
        Number.isInteger(rule.intervalValue) &&
        rule.intervalValue >= 1 &&
        rule.intervalValue <= bound;
      const unit = intervalUnitLabels[rule.intervalUnit];
      // Figma 2:73293「每隔 · 1 小时」/「每隔 · 未选间隔」（未选间隔为红）。
      return [
        text(`${t('app:scheduled_task_every_interval')}${SEP}`),
        text(
          valid ? `${rule.intervalValue} ${unit}` : t('app:scheduled_task_interval_unselected'),
          !valid
        )
      ];
    }
    // Cron：Figma 2:73711「Cron · 未设置」/ 2:73782「Cron · 表达式无效」（红）/ 2:73747「Cron · 每天 09:00 执行」。
    const cronValue = rule.cronString.trim();
    if (!cronValue) {
      return [text(`Cron${SEP}`), text(unset, true)];
    }
    const fields = cronValue.split(/\s+/).filter(Boolean);
    if (fields.length !== 5 || !nextRunAt(rule)) {
      return [text(`Cron${SEP}`), text(t('app:scheduled_task_cron_invalid_summary'), true)];
    }
    if (rule.cronPrompt && rule.cronPrompt.trim()) {
      return [text(`Cron${SEP}`), text(rule.cronPrompt.trim())];
    }
    return [text(`Cron${SEP}`), text(cronValue)];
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

  // 关闭按钮按设计稿自绘：Figma「close」图层是弹窗外框右上角 8px 的 36×36 圆角块 + 24px 细线黑色图标，
  // 底色 #F4F6F8 只在悬浮/按下时出现（默认透明），与仓库 Icon/close.tsx 的交互一致。
  // 仓库内置的 ModalCloseButton 是粗体灰色图标且无底色，因此关掉它（showCloseButton={false}）。
  // MyModal 用 padding=0，内容盒即弹窗外框，按钮用 8px 定位即可，不需要负偏移。
  return (
    <MyModal
      isOpen
      onClose={onRequestClose}
      w={'800px'}
      maxW={['90vw', '800px']}
      h={'737px'}
      maxH={'80vh'}
      overflow={'hidden'}
      padding={'0px'}
      borderRadius={'10px'}
      boxShadow={'0 4px 10px #13336B1A, 0 0 1px #13336B1A'}
      showCloseButton={false}
    >
      {/* 关闭按钮（Figma「close」：弹窗外框右上角 8px、36×36、圆角 4、内边距 4、图标 24px）。
          按钮挂在 ModalContent 上（MyModal padding=0，内容盒即弹窗外框），因此定位用 8px 即可，
          不需要负偏移，弹窗也不用放开 overflow。图标用设计系统的 close 图标（细线、黑色）。
          底色默认透明：灰底常驻会被读成「悬浮态被钉住」，改为 hover / active 才出现 #F4F6F8。 */}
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
        zIndex={1}
        _hover={{ bg: '#F4F6F8' }}
        _active={{ bg: '#F4F6F8' }}
        onClick={onRequestClose}
      >
        <Image src={ICON.close} alt={''} width={24} height={24} />
      </Flex>
      {/* 内容区：MyModal 改成 padding=0 后，这里补回 32px 内边距，弹窗几何与设计稿一致 */}
      <Flex direction={'column'} flex={'1 1 auto'} minH={0} p={'32px'}>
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
          <Text
            fontSize={'14px'}
            lineHeight={'20px'}
            color={C.onSurfaceLow}
            letterSpacing={'0.25px'}
          >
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
                label={
                  draft
                    ? t('app:scheduled_task_new_blocked')
                    : t('app:scheduled_task_limit_reached')
                }
                isDisabled={!draft && tasks.length < SCHEDULED_TASK_LIMIT}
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
                  // Figma「定时任务弹窗默认状态」：未创建完成的任务行开关显示为开启态，且不可交互。
                  toggle: <Switch size={'sm'} isChecked isReadOnly onChange={() => {}} />,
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

          {/* 右栏：任务设置（标题行与底栏固定，中间内容滚动） */}
          <Box
            flex={'1 1 0'}
            minW={0}
            display={'flex'}
            flexDirection={'column'}
            minH={0}
            overflow={'hidden'}
            bg={'white'}
          >
            {editing ? (
              <>
                {/* 可滚动内容区 */}
                <Box
                  flex={'1 1 auto'}
                  minH={0}
                  overflowY={'auto'}
                  display={'flex'}
                  flexDirection={'column'}
                >
                  {/* 标题行（随内容一起滚动；底部按钮固定在右栏底部） */}
                  <Flex
                    flexShrink={0}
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
                      key={`${editing.id ?? 'draft'}-${ruleEpoch}`}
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
                                  variable.type === VariableInputEnum.numberInput
                                    ? 'number'
                                    : 'text'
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
                </Box>

                {/* 底栏（设计稿：固定在右栏底部，左侧提示文字，右侧取消/保存） */}
                <Flex
                  alignItems={'center'}
                  justifyContent={'space-between'}
                  gap={'12px'}
                  px={'12px'}
                  py={'12px'}
                  flexShrink={0}
                  borderTop={'1px solid'}
                  borderTopColor={C.outline}
                >
                  <Text fontSize={'12px'} lineHeight={'16px'} color={C.onSurfaceLow}>
                    {t('app:scheduled_task_save_hint')}
                  </Text>
                  <Flex gap={2} flexShrink={0}>
                    <Button
                      variant={'whiteBase'}
                      isDisabled={cancelDisabled}
                      onClick={onCancelEdit}
                    >
                      {t('common:Cancel')}
                    </Button>
                    <Button variant={'primary'} isDisabled={saveDisabled} onClick={onSave}>
                      {t('app:scheduled_task_save')}
                    </Button>
                  </Flex>
                </Flex>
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
      </Flex>
      <ConfirmModal />
    </MyModal>
  );
};

export default ScheduledTaskModal;
