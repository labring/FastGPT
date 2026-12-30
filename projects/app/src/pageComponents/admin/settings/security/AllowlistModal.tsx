import React from 'react';
import { Box, Button, Flex, IconButton, Input, Text } from '@chakra-ui/react';
import { useFieldArray, useForm } from 'react-hook-form';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { InternalIpAllowlistSchema } from '@fastgpt/global/common/system/internalIpAllowlist';

type Props = {
  rules: string[];
  onConfirm: (rules: string[]) => void;
  onClose: () => void;
};

/** 弹窗独立维护草稿，确认后才更新安全策略表单。 */
const AllowlistModal = ({ rules, onConfirm, onClose }: Props) => {
  const { t } = useSafeTranslation();
  const {
    control,
    register,
    handleSubmit,
    formState: { errors }
  } = useForm({
    defaultValues: { rows: (rules.length ? rules : ['']).map((value) => ({ value })) }
  });
  const { fields, append, remove } = useFieldArray({ control, name: 'rows' });
  const confirm = handleSubmit(({ rows }) => {
    onConfirm(rows.map(({ value }) => value.trim()).filter(Boolean));
  });

  return (
    <MyModal
      title={t('admin:internal_ip_allowlist')}
      size="md"
      isCentered
      onClose={onClose}
      footer={
        <>
          <Button variant="whiteBase" onClick={onClose}>
            {t('common:Cancel')}
          </Button>
          <Button onClick={confirm}>{t('common:Confirm')}</Button>
        </>
      }
    >
      <Text color="myGray.600" mb={4}>
        {t('admin:internal_ip_allowlist_tip')}
      </Text>
      {fields.map((field, index) => {
        const error = errors.rows?.[index]?.value;
        return (
          <Box key={field.id} mb={3}>
            <Flex align="center" gap={2}>
              <Input
                {...register(`rows.${index}.value`, {
                  validate: (value) =>
                    !value.trim() ||
                    InternalIpAllowlistSchema.element.safeParse(value.trim()).success ||
                    t('admin:internal_ip_allowlist_invalid')
                })}
                aria-label={`${t('admin:internal_ip_allowlist')} ${index + 1}`}
                isInvalid={!!error}
                dir="ltr"
                placeholder={
                  index === 0 ? 'https://api.example.com' : 'https://*.apps.example.com:8443'
                }
              />
              <IconButton
                aria-label={`${t('common:Delete')} ${index + 1}`}
                variant="ghost"
                color="myGray.500"
                _hover={{ color: 'red.600', bg: 'red.50' }}
                icon={<MyIcon name="delete" w={4} />}
                onClick={() => remove(index)}
              />
            </Flex>
            {error && (
              <Text role="alert" color="red.500" fontSize="sm" mt={1}>
                {error.message}
              </Text>
            )}
          </Box>
        );
      })}
      <Button
        variant="whiteBase"
        borderStyle="dashed"
        flexShrink={0}
        leftIcon={<MyIcon name="common/addLight" w={4} />}
        onClick={() => append({ value: '' })}
      >
        {t('admin:add')}
      </Button>
    </MyModal>
  );
};

export default AllowlistModal;
