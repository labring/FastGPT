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
                  display={'flex'}
                  minW={0}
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
                  <MyTooltip label={label} showOnlyWhenOverflow>
                    <Box
                      as="span"
                      flex={1}
                      minW={0}
                      overflow={'hidden'}
                      textOverflow={'ellipsis'}
                      whiteSpace={'nowrap'}
                      color={isSelected ? 'myGray.900' : 'inherit'}
                    >
                      {label}
                    </Box>
                  </MyTooltip>
                  {item.description && (
                    <Box ml={1} flexShrink={0} display={'flex'} alignItems={'center'}>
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
