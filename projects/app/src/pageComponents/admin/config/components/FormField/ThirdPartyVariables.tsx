import { systemInstanceConfigDomainOverrideSchemaMap } from '@fastgpt/global/common/system/config/schema';
import { getConfigFormErrors } from '@/web/common/system/configFormErrors';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { Box, Button, Flex, Input, Switch, Textarea } from '@chakra-ui/react';
import type { ExternalProviderWorkflowVarType } from '@fastgpt/global/common/system/types';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useState } from 'react';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useForm, useWatch, type FieldPath } from 'react-hook-form';
import { useToast } from '@fastgpt/web/hooks/useToast';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import type { ReactNode } from 'react';

const ThirdPartyVariables = ({
  value: variableList = [],
  onChange,
  title,
  titleExtra
}: {
  value?: ExternalProviderWorkflowVarType[];
  onChange: (value: ExternalProviderWorkflowVarType[]) => void;
  title: string;
  titleExtra?: ReactNode;
}) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();

  const [currentThirdPartyVariable, setCurrentThirdPartyVariable] =
    useState<ExternalProviderWorkflowVarType>();

  const onSubmit = (data: ExternalProviderWorkflowVarType) => {
    if (variableList.find((item) => item.key === currentThirdPartyVariable?.key)) {
      const newVariableList = variableList.map((item) =>
        item.key === currentThirdPartyVariable?.key ? data : item
      );
      onChange(newVariableList);
    } else {
      onChange([...variableList, data]);
    }

    setCurrentThirdPartyVariable(undefined);
  };

  return (
    <Box minH={'400px'}>
      <Flex alignItems={'center'} justifyContent={'space-between'}>
        <Flex alignItems={'center'} gap={3}>
          <Box color={'myGray.900'} fontSize={'lg'} fontWeight={'bold'}>
            {title}
          </Box>
          {titleExtra}
        </Flex>
        <Button
          size={'sm'}
          leftIcon={<MyIcon name={'common/addLight'} width={4} />}
          onClick={() =>
            setCurrentThirdPartyVariable({
              name: '',
              key: `System_${getNanoid(6)}`,
              intro: '',
              isOpen: false
            })
          }
        >
          {t('admin:add')}
        </Button>
      </Flex>

      <Flex
        bg={'myGray.100'}
        h={8}
        mt={4}
        pl={8}
        rounded={'md'}
        alignItems={'center'}
        fontSize={'mini'}
        fontWeight={'medium'}
      >
        <Box w={2 / 10}>{t('admin:name')}</Box>
        <Box w={3 / 10} pl={4}>
          key
        </Box>
        <Box w={3 / 10}>{t('admin:description_3')}</Box>
        <Box w={1 / 10}>{t('admin:enable')}</Box>
        <Box w={1 / 10}>{t('admin:actions')}</Box>
      </Flex>

      <Flex mt={2} gap={1} flexDirection={'column'}>
        {variableList.map((item) => (
          <Flex key={item.key} alignItems={'center'} fontSize={'sm'}>
            <Box w={2 / 10} display={'flex'} alignItems={'center'} pl={4}>
              <MyIcon name={'common/variable'} width={'18px'} mr={1.5} />
              {item.name}
            </Box>
            <Box
              w={3 / 10}
              cursor={'pointer'}
              pl={4}
              onClick={() => {
                navigator.clipboard.writeText(`{{${item.key}}}`);
                toast({
                  status: 'success',
                  title: t('admin:copied')
                });
              }}
            >
              {`{{${item.key}}}`}
            </Box>
            <Box
              w={3 / 10}
              pl={3}
              whiteSpace={'nowrap'}
              overflow={'hidden'}
              textOverflow={'ellipsis'}
            >
              {item.intro}
            </Box>
            <Box w={1 / 10} pl={1}>
              <Switch
                isChecked={item.isOpen}
                size={'sm'}
                onChange={() => {
                  const newVariableList = variableList.map((currentItem) =>
                    currentItem.key === item.key
                      ? { ...currentItem, isOpen: !currentItem.isOpen }
                      : currentItem
                  );
                  onChange(newVariableList);
                }}
              />
            </Box>
            <Box w={1 / 10} display={'flex'} gap={2}>
              <Flex
                color={'myGray.500'}
                _hover={{ bg: 'myGray.05', color: 'primary.600' }}
                rounded={'xs'}
                p={1}
                cursor={'pointer'}
                onClick={() => {
                  setCurrentThirdPartyVariable(item);
                }}
              >
                <MyIcon name={'edit'} w={'16px'} />
              </Flex>
              <PopoverConfirm
                showCancel
                content={'确认删除该变量?'}
                confirmText={'删除'}
                cancelText={'取消'}
                type="delete"
                Trigger={
                  <Flex
                    color={'myGray.500'}
                    _hover={{ bg: 'myGray.05', color: 'red.500' }}
                    rounded={'xs'}
                    p={1}
                    cursor={'pointer'}
                  >
                    <MyIcon name={'delete'} w={'16px'} />
                  </Flex>
                }
                onConfirm={() => {
                  const newVariableList = variableList.filter(
                    (currentItem) => currentItem.key !== item.key
                  );
                  onChange(newVariableList);
                }}
              />
            </Box>
          </Flex>
        ))}
      </Flex>
      {currentThirdPartyVariable && (
        <ThirdPartyVariableItemModal
          currentThirdPartyVariable={currentThirdPartyVariable}
          onClose={() => setCurrentThirdPartyVariable(undefined)}
          onSubmit={onSubmit}
        />
      )}
    </Box>
  );
};

export default ThirdPartyVariables;

const ThirdPartyVariableItemModal = ({
  currentThirdPartyVariable,
  onClose,
  onSubmit
}: {
  currentThirdPartyVariable: ExternalProviderWorkflowVarType;
  onClose: () => void;
  onSubmit: (data: ExternalProviderWorkflowVarType) => void;
}) => {
  const { t } = useSafeTranslation();
  const form = useForm({
    defaultValues: currentThirdPartyVariable
  });
  const { register, setValue, control, handleSubmit } = form;
  const isOpen = useWatch({ control, name: 'isOpen' });

  return (
    <MyModal
      title={'自定义工作流变量'}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} variant={'whiteBase'}>
            {t('admin:cancel')}
          </Button>
          <Button
            onClick={handleSubmit((data) => {
              const result = systemInstanceConfigDomainOverrideSchemaMap.providers.safeParse({
                externalProviderWorkflowVariables: [data]
              });
              if (!result.success) {
                const values = form.getValues();
                const isFieldPath = (
                  path: string
                ): path is FieldPath<ExternalProviderWorkflowVarType> => {
                  let current: unknown = values;
                  for (const segment of path.split('.')) {
                    if (!current || typeof current !== 'object' || !(segment in current)) {
                      return false;
                    }
                    current = Reflect.get(current, segment);
                  }
                  return true;
                };
                getConfigFormErrors({ error: result.error, values }).forEach(
                  ({ name, message }) => {
                    if (isFieldPath(name)) {
                      form.setError(name, { type: 'validate', message });
                    }
                  }
                );
                return;
              }
              onSubmit(data);
            })}
          >
            {t('admin:ok')}
          </Button>
        </>
      }
    >
      <>
        <Box color={'myGray.900'} mb={2} fontWeight={'medium'} fontSize={'14px'}>
          {t('admin:variable_name')}
        </Box>
        <Input
          isInvalid={Boolean(form.getFieldState('name', form.formState).error)}
          {...register('name', { required: true })}
          bg={'myGray.50'}
          placeholder={'变量名'}
        />
      </>

      <>
        <Box color={'myGray.900'} mt={6} mb={2} fontWeight={'medium'} fontSize={'14px'}>
          {t('admin:description_3')}
        </Box>
        <Textarea
          isInvalid={Boolean(form.getFieldState('intro', form.formState).error)}
          {...register('intro')}
          bg={'myGray.50'}
          placeholder={'说明'}
        />
      </>

      <Flex mt={6}>
        <Box display={'flex'} color={'myGray.900'} flex={1} fontWeight={'medium'} fontSize={'14px'}>
          {t('admin:enable')}
        </Box>
        <Switch
          isChecked={Boolean(isOpen)}
          size={'sm'}
          onChange={(e) => setValue('isOpen', e.target.checked)}
        />
      </Flex>

      <>
        <Box color={'myGray.900'} mt={6} mb={2} fontWeight={'medium'} fontSize={'14px'}>
          {t('admin:usage_query_url')}
        </Box>
        <Input
          isInvalid={Boolean(form.getFieldState('url', form.formState).error)}
          {...register('url')}
          bg={'myGray.50'}
          placeholder={'使用量查询地址'}
        />
      </>
    </MyModal>
  );
};
