import React from 'react';
import { Button, type ButtonProps } from '@chakra-ui/react';
import { DEFAULT_OUT_LINK_MAX_COUNT } from '@fastgpt/global/common/system/config/schemas/resource';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useSystemStore } from '@/web/common/system/useSystemStore';

/** 各发布渠道只使用当前应用、当前渠道的链接数判断是否还能新建。 */
export default function CreateButton({
  count,
  ...props
}: Pick<ButtonProps, 'onClick' | 'children' | 'ml'> & { count: number }) {
  const { t } = useSafeTranslation();
  const { feConfigs } = useSystemStore();
  const max = feConfigs?.limit?.outLinkMaxCount ?? DEFAULT_OUT_LINK_MAX_COUNT;
  const atLimit = count >= max;
  return (
    <Button
      variant="primary"
      colorScheme="blue"
      size={['sm', 'md']}
      leftIcon={<MyIcon name="common/addLight" w="1.25rem" color="white" />}
      isDisabled={atLimit}
      title={atLimit ? t('common:core.app.share.Amount limit tip', { max }) : undefined}
      {...props}
    />
  );
}
