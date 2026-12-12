import React from 'react';
import { Box, Flex } from '@chakra-ui/react';
import MyIcon from '../Icon';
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
    // 类型面板宽度上限：右侧表单区需要稳定的控件宽度（标签 + 输入框），
    // 因此面板只占用固定份额，超出部分纵向滚动，避免三列文案把右栏挤压到无法输入。
    <Flex flexDirection={'column'} gap={4} w={'100%'} maxW={'496px'} minH={0} overflowY={'auto'}>
      {inputTypeList.map((group, groupIndex) => {
        return (
          <Box
            key={groupIndex}
            display={'grid'}
            // minmax(0, 1fr) 允许列宽收缩到文案最小内容宽度以下，
            // 否则等宽 1fr 列仍按最长单词撑宽整栏。
            gridTemplateColumns={'repeat(3, minmax(0, 1fr))'}
            gap={4}
            mt={3}
          >
            {group.map((item) => {
              const isSelected = selectedType === item.value;
              return (
                <Box
                  display={'flex'}
                  key={item.label}
                  border={'1px solid'}
                  borderColor={isSelected ? 'primary.600' : 'myGray.250'}
                  p={3}
                  rounded={'6px'}
                  fontWeight={'medium'}
                  fontSize={'14px'}
                  alignItems={'center'}
                  cursor={'pointer'}
                  boxShadow={isSelected ? '0px 0px 0px 2.4px rgba(51, 112, 255, 0.15)' : 'none'}
                  _hover={{
                    '& > svg': {
                      color: 'primary.600'
                    },
                    '& > span': {
                      color: 'myGray.900'
                    },
                    borderColor: 'primary.600',
                    boxShadow: '0px 0px 0px 2.4px rgba(51, 112, 255, 0.15)'
                  }}
                  onClick={() => onTypeChange(item.value)}
                >
                  <MyIcon
                    name={item.icon as any}
                    w={'20px'}
                    mr={1.5}
                    flexShrink={0}
                    color={isSelected ? 'primary.600' : 'myGray.400'}
                  />
                  <Box
                    as="span"
                    minW={0}
                    wordBreak={'break-word'}
                    color={isSelected ? 'myGray.900' : 'inherit'}
                  >
                    {t(item.label)}
                  </Box>
                  {item.description && <QuestionTip label={t(item.description)} ml={1} />}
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
