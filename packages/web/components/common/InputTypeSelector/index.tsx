import React from 'react';
import { Box, Flex } from '@chakra-ui/react';
import MyIcon from '../Icon';
import MyTooltip from '../MyTooltip';
import QuestionTip from '../MyTooltip/QuestionTip';
import type { InputTypeConfigItem } from './configs';
import { useTranslation } from 'next-i18next';

const InputTypeSelector = ({
  inputTypeList,
  selectedType,
  onTypeChange
}: {
  inputTypeList: InputTypeConfigItem[][];
  selectedType: string;
  onTypeChange: (type: string) => void;
}) => {
  const { t } = useTranslation();
  return (
    <Flex flexDirection={'column'} gap={4} mt={3}>
      {inputTypeList.map((group, groupIndex) => {
        return (
          <Box key={groupIndex} display={'grid'} gridTemplateColumns={'repeat(2, 1fr)'} gap={4}>
            {group.map((item) => {
              const isSelected = selectedType === item.value;
              const label = t(item.label);
              return (
                <Box
                  key={item.label}
                  position={'relative'}
                  display={'flex'}
                  minW={0}
                  border={'1px solid'}
                  borderColor={isSelected ? 'primary.600' : 'myGray.250'}
                  p={3}
                  rounded={'6px'}
                  fontWeight={'medium'}
                  fontSize={'14px'}
                  alignItems={'center'}
                  boxShadow={isSelected ? '0px 0px 0px 2.4px rgba(51, 112, 255, 0.15)' : 'none'}
                  _hover={{
                    '& > svg': {
                      color: 'primary.600'
                    },
                    '& > button': {
                      color: 'myGray.900'
                    },
                    borderColor: 'primary.600',
                    boxShadow: '0px 0px 0px 2.4px rgba(51, 112, 255, 0.15)'
                  }}
                >
                  <MyIcon
                    name={item.icon as any}
                    w={'20px'}
                    mr={1.5}
                    flexShrink={0}
                    pointerEvents={'none'}
                    color={isSelected ? 'primary.600' : 'myGray.400'}
                  />
                  {/* 让实际发生单行截断且直接接收 MyTooltip 测量与焦点事件的元素成为原生按钮，
                      并通过相对卡片定位的 ::after 伪元素保留整卡点击热区与外圈焦点环。 */}
                  <MyTooltip label={label} showOnlyWhenOverflow>
                    <Box
                      as="button"
                      type="button"
                      aria-pressed={isSelected}
                      display={'block'}
                      flex={1}
                      minW={0}
                      bg={'transparent'}
                      border={'none'}
                      p={0}
                      textAlign={'left'}
                      fontWeight={'inherit'}
                      fontSize={'inherit'}
                      lineHeight={'inherit'}
                      cursor={'pointer'}
                      overflow={'hidden'}
                      textOverflow={'ellipsis'}
                      whiteSpace={'nowrap'}
                      color={isSelected ? 'myGray.900' : 'inherit'}
                      outline={'none'}
                      _after={{
                        content: '""',
                        position: 'absolute',
                        inset: 0,
                        rounded: '6px'
                      }}
                      _focusVisible={{
                        color: 'myGray.900',
                        _after: {
                          outline: '2px solid',
                          outlineColor: 'primary.600',
                          outlineOffset: '2px'
                        }
                      }}
                      onClick={() => onTypeChange(item.value)}
                    >
                      {label}
                    </Box>
                  </MyTooltip>
                  {item.description && (
                    <Box
                      ml={1}
                      flexShrink={0}
                      display={'flex'}
                      alignItems={'center'}
                      position={'relative'}
                      zIndex={1}
                    >
                      <QuestionTip label={t(item.description)} />
                    </Box>
                  )}
                </Box>
              );
            })}
          </Box>
        );
      })}
    </Flex>
  );
};

export default InputTypeSelector;
