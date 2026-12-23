import React, { useMemo, useState } from 'react';
import {
  Box,
  Checkbox,
  Flex,
  Input,
  type InputProps,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Portal,
  useDisclosure
} from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { SingleDateTimePicker } from '@fastgpt/web/components/common/DateTimePicker';
import MyNumberInput from '@fastgpt/web/components/common/Input/NumberInput';
import {
  DatasetCollectionTagTypeEnum,
  type DatasetTagType
} from '@fastgpt/global/core/dataset/type';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  formatCollectionTagValueText,
  OVERFLOW_CHIP_GAP_PX,
  useOverflowChipCount
} from './TagCommon';

export const tagInputBaseStyles: InputProps = {
  h: '36px',
  borderRadius: 'sm',
  border: '1px solid',
  borderColor: 'myGray.200',
  bg: 'white',
  fontSize: 'sm',
  color: 'myGray.900',
  px: 3,
  _hover: {
    borderColor: 'primary.300'
  },
  _focus: {
    borderColor: 'primary.600',
    boxShadow: 'focus'
  },
  _placeholder: {
    color: 'myGray.500',
    fontSize: 'sm'
  }
};
const StringTagInput = ({
  value,
  onChange,
  placeholder
}: {
  value?: string;
  onChange: (val: string) => void;
  placeholder?: string;
}) => {
  const { t } = useTranslation();

  return (
    <Input
      {...tagInputBaseStyles}
      value={value ?? ''}
      placeholder={placeholder ?? t('dataset:tag.fill_value')}
      onChange={(e) => onChange(e.target.value)}
    />
  );
};

/** 与左侧切换区拼接时去掉左圆角，保留自身边框与 focus（对齐判断器 / 变量更新）。 */
const joinedFieldStyles = {
  borderLeftRadius: 'none' as const
};

export const NumberTagInput = ({
  value,
  onChange,
  placeholder,
  showStepper = true,
  joined
}: {
  value?: number | string;
  onChange: (val: number | '') => void;
  placeholder?: string;
  showStepper?: boolean;
  joined?: boolean;
}) => {
  const { t } = useTranslation();
  const placeholderText = placeholder ?? t('dataset:tag.fill_integer');

  if (showStepper) {
    return (
      <MyNumberInput
        variant={'whiteOutline'}
        h={'36px'}
        w={'100%'}
        fontSize={'sm'}
        precision={0}
        step={1}
        inputFieldProps={{
          h: '36px',
          px: 3,
          bg: 'white',
          fontSize: 'sm',
          color: 'myGray.900',
          textAlign: 'left',
          borderRadius: 'sm',
          borderColor: 'myGray.200',
          _focus: {
            borderColor: 'primary.600',
            boxShadow: 'focus'
          },
          ...(joined ? joinedFieldStyles : {})
        }}
        value={value === undefined || value === '' ? '' : Number(value)}
        placeholder={placeholderText}
        onChange={(val) => onChange(val === undefined ? '' : val)}
      />
    );
  }

  return (
    <Input
      {...tagInputBaseStyles}
      {...(joined ? joinedFieldStyles : {})}
      type={'number'}
      value={value === undefined ? '' : value}
      placeholder={placeholderText}
      onChange={(e) => {
        const val = e.target.value;
        if (val === '') {
          onChange('');
        } else {
          const num = Number(val);
          if (!Number.isNaN(num)) {
            onChange(num);
          }
        }
      }}
    />
  );
};

export const DateTimeTagInput = ({
  value,
  onChange,
  placeholder,
  joined,
  usePortal
}: {
  value?: number | string;
  onChange: (val: number | undefined) => void;
  placeholder?: string;
  joined?: boolean;
  usePortal?: boolean;
}) => (
  <SingleDateTimePicker
    value={value === undefined || value === '' ? undefined : Number(value)}
    onChange={onChange}
    placeholder={placeholder}
    usePortal={usePortal ?? !joined}
    w={'100%'}
    {...(joined ? joinedFieldStyles : {})}
  />
);

/** 设置标签弹窗里的标签名称下拉：搜索已有标签并单选，底部「标签管理」打开标签管理弹窗。 */
export const TagNameSelect = ({
  value,
  selectedLabel,
  isDisabled = false,
  options,
  onChange,
  onManage
}: {
  value?: string;
  selectedLabel?: string;
  isDisabled?: boolean;
  options: { label: string; value: string }[];
  onChange: (val: string) => void;
  onManage: () => void;
}) => {
  const { t } = useTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [search, setSearch] = useState('');

  const selected = options.find((opt) => opt.value === value);
  const displayLabel = selected?.label || selectedLabel;
  const filteredOptions = useMemo(() => {
    const trimmed = search.trim().toLowerCase();
    if (!trimmed) return options;
    return options.filter((opt) => opt.label.toLowerCase().includes(trimmed));
  }, [options, search]);

  const handleClose = () => {
    setSearch('');
    onClose();
  };

  if (isDisabled) {
    return (
      <Flex
        {...tagInputBaseStyles}
        w={'152px'}
        alignItems={'center'}
        justifyContent={'space-between'}
        px={3}
        cursor={'not-allowed'}
        bg={'myGray.50'}
        opacity={0.7}
        overflow={'hidden'}
        aria-disabled={true}
      >
        <MyTooltip label={displayLabel || ''} showOnlyWhenOverflow shouldWrapChildren={false}>
          <Box
            flex={1}
            minW={0}
            color={'myGray.600'}
            overflow={'hidden'}
            textOverflow={'ellipsis'}
            whiteSpace={'nowrap'}
          >
            {displayLabel || t('dataset:tag.select_tag')}
          </Box>
        </MyTooltip>
        <MyIcon
          name={'core/chat/chevronDown'}
          w={'16px'}
          h={'16px'}
          color={'myGray.400'}
          flexShrink={0}
          ml={2}
        />
      </Flex>
    );
  }

  return (
    <Popover
      isOpen={isOpen}
      onOpen={onOpen}
      onClose={handleClose}
      placement={'bottom-start'}
      closeOnBlur
      matchWidth
      gutter={4}
    >
      <PopoverTrigger>
        <Flex
          {...tagInputBaseStyles}
          w={'152px'}
          alignItems={'center'}
          justifyContent={'space-between'}
          px={3}
          cursor={'pointer'}
          overflow={'hidden'}
          borderColor={isOpen ? 'primary.600' : 'myGray.200'}
          boxShadow={isOpen ? 'focus' : 'none'}
        >
          <MyTooltip label={displayLabel || ''} showOnlyWhenOverflow shouldWrapChildren={false}>
            <Box
              flex={1}
              minW={0}
              color={displayLabel ? 'myGray.900' : 'myGray.500'}
              overflow={'hidden'}
              textOverflow={'ellipsis'}
              whiteSpace={'nowrap'}
            >
              {displayLabel || t('dataset:tag.select_tag')}
            </Box>
          </MyTooltip>
          <MyIcon
            name={'core/chat/chevronDown'}
            w={'16px'}
            h={'16px'}
            color={'myGray.500'}
            flexShrink={0}
            ml={2}
          />
        </Flex>
      </PopoverTrigger>
      <Portal>
        <PopoverContent
          w={'152px'}
          p={'6px'}
          bg={'white'}
          borderRadius={'sm'}
          borderWidth={0}
          boxShadow={'0px 4px 5px rgba(19, 51, 107, 0.1), 0px 0px 0.5px rgba(19, 51, 107, 0.1)'}
          _focusVisible={{ outline: 'none' }}
        >
          <Flex direction={'column'} w={'full'} gap={'2px'}>
            <Input
              value={search}
              placeholder={t('common:Search')}
              h={'32px'}
              px={1}
              fontSize={'xs'}
              borderRadius={'sm'}
              border={'1px solid'}
              borderColor={'myGray.200'}
              _placeholder={{ color: 'myGray.500' }}
              _focus={{
                borderColor: 'primary.600',
                boxShadow: 'focus'
              }}
              onChange={(e) => setSearch(e.target.value)}
            />
            <Flex maxH={'160px'} overflowY={'auto'} direction={'column'} gap={1}>
              {filteredOptions.length === 0 ? (
                <Box px={1} py={2} fontSize={'xs'} color={'myGray.500'} textAlign={'center'}>
                  {t('common:no_select_data')}
                </Box>
              ) : (
                filteredOptions.map((opt) => {
                  const isSelected = opt.value === value;
                  return (
                    <Flex
                      key={opt.value}
                      alignItems={'center'}
                      h={'28px'}
                      px={1}
                      py={'6px'}
                      borderRadius={'xs'}
                      cursor={'pointer'}
                      fontSize={'xs'}
                      fontWeight={'medium'}
                      color={isSelected ? 'primary.700' : 'myGray.600'}
                      bg={isSelected ? 'primary.50' : 'transparent'}
                      _hover={{ bg: 'primary.50', color: 'primary.700' }}
                      onClick={() => {
                        if (opt.value !== value) onChange(opt.value);
                        handleClose();
                      }}
                    >
                      <MyTooltip label={opt.label} showOnlyWhenOverflow shouldWrapChildren={false}>
                        <Box
                          flex={1}
                          minW={0}
                          overflow={'hidden'}
                          textOverflow={'ellipsis'}
                          whiteSpace={'nowrap'}
                        >
                          {opt.label}
                        </Box>
                      </MyTooltip>
                    </Flex>
                  );
                })
              )}
            </Flex>
            <Box borderTop={'1px solid'} borderColor={'myGray.200'} />
            <Flex
              alignItems={'center'}
              gap={2}
              h={'28px'}
              px={1}
              py={'6px'}
              borderRadius={'xs'}
              cursor={'pointer'}
              color={'primary.700'}
              _hover={{ bg: 'primary.50' }}
              onClick={() => {
                handleClose();
                onManage();
              }}
            >
              <MyIcon name={'core/dataset/tag'} w={'16px'} h={'16px'} color={'primary.700'} />
              <Box fontSize={'xs'} fontWeight={'medium'}>
                {t('dataset:tag.manage')}
              </Box>
            </Flex>
          </Flex>
        </PopoverContent>
      </Portal>
    </Popover>
  );
};

const ARRAY_OPTION_HOVER_BG = 'rgba(17, 24, 36, 0.05)';

const ArraySelectedChip = ({
  opt,
  onRemove
}: {
  opt: string;
  onRemove?: (opt: string, e: React.MouseEvent) => void;
}) => (
  <Flex
    data-tag-chip
    alignItems={'center'}
    gap={1}
    h={'24px'}
    bg={'myGray.100'}
    color={'myGray.900'}
    px={1}
    py={'2px'}
    borderRadius={'xs'}
    fontSize={'sm'}
    lineHeight={'20px'}
    letterSpacing={'0.25px'}
    flex={'0 1 auto'}
    minW={0}
    maxW={'100%'}
    overflow={'hidden'}
  >
    <MyTooltip label={opt} showOnlyWhenOverflow shouldWrapChildren={false}>
      <Box
        flex={1}
        maxW={'120px'}
        minW={0}
        overflow={'hidden'}
        textOverflow={'ellipsis'}
        whiteSpace={'nowrap'}
      >
        {opt}
      </Box>
    </MyTooltip>
    {onRemove && (
      <Flex
        as={'button'}
        type={'button'}
        alignItems={'center'}
        justifyContent={'center'}
        w={'16px'}
        h={'16px'}
        flexShrink={0}
        cursor={'pointer'}
        color={'myGray.500'}
        _hover={{ color: 'myGray.700' }}
        onClick={(e) => onRemove(opt, e)}
      >
        <MyIcon name={'close'} w={'16px'} h={'16px'} />
      </Flex>
    )}
  </Flex>
);

const ArrayOverflowChip = ({ count }: { count: number }) => (
  <Flex
    data-overflow-chip
    alignItems={'center'}
    h={'24px'}
    px={2}
    bg={'myGray.100'}
    color={'myGray.600'}
    borderRadius={'full'}
    fontSize={'xs'}
    lineHeight={'16px'}
    flexShrink={0}
  >
    {`+${count}`}
  </Flex>
);

export const ArrayTagSelect = ({
  options,
  value = [],
  onChange,
  onCreateOption,
  allowCreate = true,
  placeholder,
  joined,
  usePortal
}: {
  options: string[];
  value?: string[];
  onChange: (val: string[]) => void;
  onCreateOption?: (option: string) => void;
  allowCreate?: boolean;
  placeholder?: string;
  joined?: boolean;
  usePortal?: boolean;
}) => {
  const { t } = useTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [search, setSearch] = useState('');
  const { containerRef, measureRef, visibleCount } = useOverflowChipCount({
    itemKey: value,
    itemCount: value.length
  });

  const allOptions = useMemo(() => {
    const list = [...options];
    for (const v of value) {
      if (v && !list.includes(v)) {
        list.push(v);
      }
    }
    return list.filter(Boolean);
  }, [options, value]);

  const filteredOptions = useMemo(() => {
    const trimmed = search.trim().toLowerCase();
    if (!trimmed) return allOptions;
    return allOptions.filter((opt) => opt.toLowerCase().includes(trimmed));
  }, [search, allOptions]);

  const canCreate = Boolean(
    allowCreate &&
    search.trim() &&
    !allOptions.some((opt) => opt.toLowerCase() === search.trim().toLowerCase())
  );

  const handleCreateOption = () => {
    const trimmed = search.trim();
    if (!trimmed) return;
    if (!value.includes(trimmed)) {
      onChange([...value, trimmed]);
    }
    onCreateOption?.(trimmed);
    setSearch('');
  };

  const handleToggleOption = (opt: string) => {
    if (value.includes(opt)) {
      onChange(value.filter((v) => v !== opt));
    } else {
      onChange([...value, opt]);
    }
  };

  const handleToggleAll = () => {
    if (allOptions.length === 0) return;
    const isAllSelected = allOptions.every((opt) => value.includes(opt));
    if (isAllSelected) {
      onChange([]);
    } else {
      onChange(allOptions);
    }
  };

  const handleRemoveOption = (opt: string, e: React.MouseEvent) => {
    e.stopPropagation();
    onChange(value.filter((v) => v !== opt));
  };

  const visibleValues = value.slice(0, visibleCount);
  const overflowCount = Math.max(value.length - visibleCount, 0);

  const popoverContent = (
    <PopoverContent
      className="nowheel"
      w={joined ? '240px' : '370px'}
      minW={joined ? 'full' : undefined}
      maxW={'360px'}
      p={1.5}
      bg={'white'}
      borderRadius={'sm'}
      boxShadow={'0px 4px 5px rgba(19, 51, 107, 0.1), 0px 0px 0.5px rgba(19, 51, 107, 0.1)'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      _focusVisible={{ outline: 'none' }}
      zIndex={1500}
    >
      <Flex direction={'column'} w={'full'} gap={1}>
        <Input
          value={search}
          placeholder={allowCreate ? t('dataset:tag.search_or_create_option') : t('common:Search')}
          h={'32px'}
          px={2}
          fontSize={'xs'}
          borderRadius={'sm'}
          border={'1px solid'}
          borderColor={'myGray.200'}
          _focus={{
            borderColor: 'primary.600',
            boxShadow: 'focus'
          }}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (allowCreate) handleCreateOption();
            }
          }}
        />

        {canCreate && (
          <Flex
            alignItems={'center'}
            gap={2}
            h={'28px'}
            px={1}
            borderRadius={'xs'}
            bg={ARRAY_OPTION_HOVER_BG}
            cursor={'pointer'}
            _hover={{ bg: 'myGray.100' }}
            onClick={handleCreateOption}
          >
            <Box fontSize={'xs'} color={'myGray.500'} flexShrink={0}>
              {t('dataset:tag.create_option')}
            </Box>
            <MyTooltip label={search.trim()} showOnlyWhenOverflow shouldWrapChildren={false}>
              <Box
                flex={1}
                minW={0}
                fontSize={'xs'}
                fontWeight={'medium'}
                color={'myGray.600'}
                overflow={'hidden'}
                textOverflow={'ellipsis'}
                whiteSpace={'nowrap'}
              >
                {search.trim()}
              </Box>
            </MyTooltip>
          </Flex>
        )}

        {!search.trim() && allOptions.length > 0 && (
          <>
            <Flex
              alignItems={'center'}
              h={'28px'}
              px={1}
              borderRadius={'xs'}
              cursor={'pointer'}
              _hover={{ bg: ARRAY_OPTION_HOVER_BG }}
              onClick={handleToggleAll}
            >
              <Box fontSize={'xs'} fontWeight={'medium'} color={'myGray.600'}>
                {t('common:All')}
              </Box>
            </Flex>
            <Box borderBottom={'1px solid'} borderColor={'myGray.150'} />
          </>
        )}

        <Flex maxH={'160px'} overflowY={'auto'} direction={'column'} gap={1}>
          {filteredOptions.length === 0 && !canCreate ? (
            <Box px={1} py={2} fontSize={'xs'} color={'myGray.500'} textAlign={'center'}>
              {t('common:no_select_data')}
            </Box>
          ) : (
            filteredOptions.map((opt) => {
              const isChecked = value.includes(opt);
              return (
                <Flex
                  key={opt}
                  alignItems={'center'}
                  gap={2}
                  h={'28px'}
                  px={1}
                  borderRadius={'xs'}
                  cursor={'pointer'}
                  bg={isChecked ? ARRAY_OPTION_HOVER_BG : 'transparent'}
                  _hover={{ bg: ARRAY_OPTION_HOVER_BG }}
                  onClick={() => handleToggleOption(opt)}
                >
                  <Checkbox
                    isChecked={isChecked}
                    pointerEvents={'none'}
                    size={'sm'}
                    borderRadius={'xs'}
                    icon={<MyIcon name={'common/check'} w={'10px'} />}
                    sx={{
                      // 自定义勾图标不会走 Chakra 未选中时的隐藏，悬浮会露出白勾
                      '.chakra-checkbox__control:not([data-checked]) svg': { opacity: 0 }
                    }}
                  />
                  <MyTooltip label={opt} showOnlyWhenOverflow shouldWrapChildren={false}>
                    <Box
                      flex={1}
                      minW={0}
                      fontSize={'xs'}
                      fontWeight={'medium'}
                      color={'myGray.600'}
                      overflow={'hidden'}
                      textOverflow={'ellipsis'}
                      whiteSpace={'nowrap'}
                    >
                      {opt}
                    </Box>
                  </MyTooltip>
                </Flex>
              );
            })
          )}
        </Flex>
      </Flex>
    </PopoverContent>
  );

  return (
    <Popover
      isOpen={isOpen}
      onOpen={onOpen}
      onClose={() => {
        setSearch('');
        onClose();
      }}
      placement={'bottom-start'}
      closeOnBlur
      autoFocus={false}
      matchWidth={!joined}
      gutter={4}
    >
      <PopoverTrigger>
        <Flex
          className={joined ? 'nowheel' : undefined}
          {...tagInputBaseStyles}
          alignItems={'center'}
          justifyContent={'space-between'}
          px={3}
          cursor={'pointer'}
          overflow={'hidden'}
          borderColor={isOpen ? 'primary.600' : 'myGray.200'}
          boxShadow={isOpen ? 'focus' : 'none'}
          {...(joined ? joinedFieldStyles : {})}
        >
          <Flex position={'relative'} flex={'1 1 auto'} minW={0} h={'24px'} alignItems={'center'}>
            {value.length === 0 ? (
              <Box
                color={'myGray.500'}
                fontSize={'sm'}
                whiteSpace={'nowrap'}
                overflow={'hidden'}
                textOverflow={'ellipsis'}
              >
                {placeholder ?? t('dataset:tag.select_options')}
              </Box>
            ) : (
              <>
                <Flex
                  ref={measureRef}
                  position={'absolute'}
                  visibility={'hidden'}
                  pointerEvents={'none'}
                  alignItems={'center'}
                  gap={`${OVERFLOW_CHIP_GAP_PX}px`}
                  whiteSpace={'nowrap'}
                  h={0}
                  overflow={'hidden'}
                >
                  {value.map((opt) => (
                    <ArraySelectedChip key={opt} opt={opt} onRemove={handleRemoveOption} />
                  ))}
                  <ArrayOverflowChip count={value.length} />
                </Flex>
                <Flex
                  ref={containerRef}
                  alignItems={'center'}
                  gap={`${OVERFLOW_CHIP_GAP_PX}px`}
                  w={'100%'}
                  minW={0}
                  h={'24px'}
                  overflow={'hidden'}
                >
                  {visibleValues.map((opt) => (
                    <ArraySelectedChip key={opt} opt={opt} onRemove={handleRemoveOption} />
                  ))}
                  {overflowCount > 0 && <ArrayOverflowChip count={overflowCount} />}
                </Flex>
              </>
            )}
          </Flex>
          <MyIcon
            name={'core/chat/chevronDown'}
            w={'16px'}
            h={'16px'}
            color={'myGray.500'}
            flexShrink={0}
            ml={2}
          />
        </Flex>
      </PopoverTrigger>
      {(usePortal ?? !joined) ? <Portal>{popoverContent}</Portal> : popoverContent}
    </Popover>
  );
};

/** 按标签类型渲染对应输入。未选标签时展示禁用占位。 */
export const TagValueField = ({
  tag,
  value,
  onChange,
  onCreateOption,
  disabledPlaceholder,
  numberShowStepper,
  numberPlaceholder,
  arrayPlaceholder
}: {
  tag?: DatasetTagType;
  value: string | number | string[];
  onChange: (val: string | number | string[]) => void;
  onCreateOption?: (option: string) => void;
  disabledPlaceholder?: string;
  numberShowStepper?: boolean;
  numberPlaceholder?: string;
  arrayPlaceholder?: string;
}) => {
  const { t } = useTranslation();

  if (!tag || tag.tagType === UNKNOWN_ENUM_VALUE) {
    return (
      <Input
        {...tagInputBaseStyles}
        isDisabled
        value={
          tag?.tagType === UNKNOWN_ENUM_VALUE
            ? formatCollectionTagValueText(value, tag.tagType)
            : ''
        }
        placeholder={
          tag?.tagType === UNKNOWN_ENUM_VALUE
            ? t('common:UnKnow')
            : (disabledPlaceholder ?? t('dataset:tag.fill_value'))
        }
      />
    );
  }

  if (tag.tagType === DatasetCollectionTagTypeEnum.number) {
    return (
      <NumberTagInput
        showStepper={numberShowStepper ?? true}
        value={value as number}
        placeholder={numberPlaceholder}
        onChange={(val) => onChange(val)}
      />
    );
  }

  if (tag.tagType === DatasetCollectionTagTypeEnum.datetime) {
    return <DateTimeTagInput value={value as number} onChange={(val) => onChange(val ?? '')} />;
  }

  if (tag.tagType === DatasetCollectionTagTypeEnum.array) {
    return (
      <ArrayTagSelect
        options={tag.options ?? []}
        placeholder={arrayPlaceholder}
        value={Array.isArray(value) ? value : value ? [String(value)] : []}
        onChange={(val) => onChange(val)}
        onCreateOption={onCreateOption}
      />
    );
  }

  return (
    <StringTagInput
      value={typeof value === 'string' ? value : String(value ?? '')}
      onChange={(val) => onChange(val)}
    />
  );
};
