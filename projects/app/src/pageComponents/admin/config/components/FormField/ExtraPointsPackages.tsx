import { SubPlanInputSchema } from '@fastgpt/global/support/wallet/sub/type';
import { getConfigFormErrors } from '@/web/common/system/configFormErrors';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import {
  Box,
  Button,
  Flex,
  HStack,
  IconButton,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  Tr
} from '@chakra-ui/react';
import type { PointsPackageItem } from '@fastgpt/global/support/wallet/sub/type';
import React, { useMemo, useState } from 'react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useForm, type FieldPath } from 'react-hook-form';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MyNumberInput from '@fastgpt/web/components/common/Input/NumberInput';
import MySelect from '@fastgpt/web/components/common/MySelect';

const AddPackageModal = ({
  onClose,
  onSubmit,
  editingPackage
}: {
  onClose: () => void;
  onSubmit: (data: PointsPackageItem) => void;
  editingPackage?: PointsPackageItem;
}) => {
  const { t } = useSafeTranslation();
  const form = useForm<PointsPackageItem>({
    defaultValues: editingPackage || {
      points: 1000,
      month: 1,
      price: 15,
      activityBonusPoints: 0
    }
  });
  const { handleSubmit, watch, setValue } = form;

  const handleFormSubmit = (data: PointsPackageItem) => {
    const parsed = SubPlanInputSchema.safeParse({ extraPoints: { packages: [data] } });
    if (!parsed.success) {
      const values = form.getValues();
      const isFieldPath = (path: string): path is FieldPath<PointsPackageItem> => {
        let current: unknown = values;
        for (const segment of path.split('.')) {
          if (!current || typeof current !== 'object' || !(segment in current)) {
            return false;
          }
          current = Reflect.get(current, segment);
        }
        return true;
      };
      getConfigFormErrors({ error: parsed.error, values }).forEach(({ name, message }) => {
        if (isFieldPath(name)) {
          form.setError(name, { type: 'validate', message });
        }
      });
      return;
    }
    onSubmit(data);
    onClose();
  };

  return (
    <MyModal
      isOpen
      title={t('admin:extra_ai_points_fee_config')}
      isCentered
      minW={'600px'}
      footer={
        <>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('admin:cancel')}
          </Button>
          <Button
            onClick={() => {
              form.clearErrors();
              void handleSubmit(handleFormSubmit)();
            }}
          >
            {t('admin:confirm')}
          </Button>
        </>
      }
    >
      <Flex mb={6} gap={8}>
        <Box flex={1}>
          <FormLabel mb={2}>{t('admin:points')}</FormLabel>
          <MyNumberInput
            isInvalid={Boolean(form.getFieldState('points', form.formState).error)}
            value={watch('points')}
            min={0}
            step={1000}
            onChange={(e) => {
              setValue('points', e || 0);
            }}
            placeholder={t('admin:enter_points')}
          />
        </Box>
        <Box flex={1}>
          <FormLabel mb={2}>{t('admin:validity')}</FormLabel>
          <MySelect
            isInvalid={Boolean(form.getFieldState('month', form.formState).error)}
            bg={'myGray.50'}
            h={10}
            value={watch('month')}
            onChange={(e) => {
              setValue('month', Number(e));
            }}
            list={Array.from({ length: 12 }, (_, i) => ({
              value: i + 1,
              label: i + 1 === 12 ? '1 年' : `${i + 1} 个月`
            }))}
          />
        </Box>
      </Flex>
      <Flex mb={6} gap={8}>
        <Box flex={1}>
          <FormLabel mb={2}>{t('admin:price')}</FormLabel>
          <MyNumberInput
            isInvalid={Boolean(form.getFieldState('price', form.formState).error)}
            value={watch('price')}
            min={0}
            onChange={(e) => {
              setValue('price', e || 0);
            }}
            placeholder={t('admin:enter_price')}
          />
        </Box>
      </Flex>
      <Flex mb={6} gap={8}>
        <Box flex={1}>
          <FormLabel mb={2}>{t('admin:campaign_bonus_points')}</FormLabel>
          <MyNumberInput
            isInvalid={Boolean(form.getFieldState('activityBonusPoints', form.formState).error)}
            value={watch('activityBonusPoints')}
            min={0}
            onChange={(e) => {
              setValue('activityBonusPoints', e || 0);
            }}
            placeholder={t('admin:default_0')}
          />
        </Box>
      </Flex>
    </MyModal>
  );
};

const ExtraPointsPackages = ({
  value,
  onChange
}: {
  value: PointsPackageItem[];
  onChange: (value: PointsPackageItem[]) => void;
}) => {
  const { t } = useSafeTranslation();
  const [isAddingPackage, setIsAddingPackage] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number>();

  const packages = useMemo<PointsPackageItem[]>(() => {
    return Array.isArray(value) ? value : [];
  }, [value]);

  const handleAddPackage = (newPackage: PointsPackageItem) => {
    if (editingIndex === undefined) {
      onChange([...packages, newPackage]);
    } else {
      const updatedPackages = [...packages];
      updatedPackages[editingIndex] = newPackage;
      onChange(updatedPackages);
      setEditingIndex(undefined);
    }
    setIsAddingPackage(false);
  };

  const handleDeletePackage = (index: number) => {
    const updatedPackages = packages.filter((_, i) => i !== index);
    onChange(updatedPackages);
  };

  const handleEditPackage = (index: number) => {
    setEditingIndex(index);
    setIsAddingPackage(true);
  };

  const getMonthText = (month: number) => {
    if (month === 12) return '1 年';
    return `${month} 个月`;
  };

  return (
    <>
      <Box>
        <Flex justifyContent="space-between" alignItems="center" mb={4}>
          <Box color={'myGray.900'}>{t('admin:extra_ai_points_fee')}</Box>
          <Box flex={1} />
          <Button
            variant={'primaryOutline'}
            size={'xs'}
            isDisabled={value.length >= 9}
            onClick={() => {
              setEditingIndex(undefined);
              setIsAddingPackage(true);
            }}
          >
            {t('admin:add')}
          </Button>
        </Flex>

        <Box border={'1px solid'} borderColor={'myGray.200'} borderRadius={'md'}>
          <Table size="sm">
            <Thead h={10}>
              <Tr>
                <Th>{t('admin:points')}</Th>
                <Th>{t('admin:validity')}</Th>
                <Th>{t('admin:price')}</Th>
                <Th>{t('admin:campaign_bonus_points')}</Th>
                <Th w={'100px'}>{t('admin:actions')}</Th>
              </Tr>
            </Thead>
            <Tbody>
              {packages.map((pkg, index) => {
                const isLast = index === packages.length - 1;
                return (
                  <Tr key={index}>
                    <Td borderBottom={isLast ? 'none' : '1px solid'} borderColor={'myGray.200'}>
                      {pkg.points.toLocaleString()}
                    </Td>
                    <Td borderBottom={isLast ? 'none' : '1px solid'} borderColor={'myGray.200'}>
                      {getMonthText(pkg.month)}
                    </Td>
                    <Td borderBottom={isLast ? 'none' : '1px solid'} borderColor={'myGray.200'}>
                      ¥ {pkg.price}
                    </Td>
                    <Td borderBottom={isLast ? 'none' : '1px solid'} borderColor={'myGray.200'}>
                      {pkg.activityBonusPoints?.toLocaleString() || '-'}
                    </Td>
                    <Td borderBottom={isLast ? 'none' : '1px solid'} borderColor={'myGray.200'}>
                      <HStack spacing={2}>
                        <IconButton
                          aria-label={t('admin:edit')}
                          icon={<MyIcon name="common/settingLight" w={'14px'} />}
                          size="xs"
                          variant={'whitePrimary'}
                          onClick={() => handleEditPackage(index)}
                        />
                        <IconButton
                          aria-label={t('admin:delete')}
                          icon={<MyIcon name="delete" w={'14px'} />}
                          size="xs"
                          variant={'whiteDanger'}
                          onClick={() => handleDeletePackage(index)}
                        />
                      </HStack>
                    </Td>
                  </Tr>
                );
              })}
            </Tbody>
          </Table>
        </Box>
      </Box>

      {isAddingPackage && (
        <AddPackageModal
          editingPackage={editingIndex === undefined ? undefined : packages[editingIndex]}
          onClose={() => {
            setIsAddingPackage(false);
            setEditingIndex(undefined);
          }}
          onSubmit={handleAddPackage}
        />
      )}
    </>
  );
};

export default React.memo(ExtraPointsPackages);
