import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import { Box, Flex } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useTranslation } from 'next-i18next';
import MyImage from '@fastgpt/web/components/common/Image/MyImage';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { listCustomDomain } from '@/web/support/customDomain/api';
import { useState, useMemo } from 'react';
import MySelect from '@fastgpt/web/components/common/MySelect';

export type ShowShareLinkModalProps = {
  shareLink: string;
  onClose: () => void;
  img: string;
  defaultDomain?: boolean;
  showCustomDomainSelector?: boolean;
};

export const ShareLinkContainer = ({
  shareLink,
  img,
  defaultDomain = true,
  showCustomDomainSelector = false
}: {
  shareLink: string;
  img: string;
  defaultDomain?: boolean;
  showCustomDomainSelector?: boolean;
}) => {
  const { copyData } = useCopyData();
  const { t } = useTranslation();
  const [selectedDomain, setSelectedDomain] = useState<string | undefined>(undefined);

  const { data: customDomainList = [] } = useRequest(listCustomDomain, {
    manual: !showCustomDomainSelector
  });

  // 从 shareLink 中提取原始域名
  const originalDomain = useMemo(() => {
    try {
      const url = new URL(shareLink);
      return url.origin;
    } catch {
      return '';
    }
  }, [shareLink]);

  // 处理域名选择选项
  const domainOptions = useMemo(() => {
    const defaultOption = [
      {
        label: t('publish:use_default_domain'),
        value: ''
      }
    ];

    // 只显示已激活的自定义域名
    const activeDomains = customDomainList
      .filter((item) => item.status === 'active')
      .map((item) => ({
        label: item.domain,
        value: item.domain
      }));

    return activeDomains.length === 0
      ? [...defaultOption]
      : [...(defaultDomain ? defaultOption : []), ...activeDomains];
  }, [customDomainList, defaultDomain, t]);

  const customDomain = selectedDomain ?? (defaultDomain ? undefined : domainOptions[0]?.value);

  // 计算显示的分享链接（使用自定义域名替换原始域名）
  const displayShareLink = useMemo(() => {
    if (!customDomain || !originalDomain) {
      return shareLink;
    }
    return shareLink.replace(originalDomain, `https://${customDomain}`);
  }, [shareLink, customDomain, originalDomain]);

  return (
    <>
      {/* 自定义域名选择器 */}
      {showCustomDomainSelector && domainOptions.length > 1 && (
        <Box mb={4}>
          <MySelect
            value={customDomain || ''}
            list={domainOptions}
            onChange={(value) => setSelectedDomain(value || undefined)}
          />
        </Box>
      )}

      <Box borderRadius={'md'} bg={'myGray.100'} overflow={'hidden'} fontSize={'sm'}>
        <Flex
          p={3}
          bg={'myWhite.500'}
          border="base"
          borderTopLeftRadius={'md'}
          borderTopRightRadius={'md'}
        >
          <Box flex={1}>{t('publish:copy_link_hint')}</Box>
          <MyIcon
            name={'copy'}
            w={'16px'}
            color={'myGray.600'}
            cursor={'pointer'}
            _hover={{ color: 'primary.500' }}
            onClick={() => copyData(displayShareLink)}
          />
        </Flex>
        <Box whiteSpace={'pre'} p={3} overflowX={'auto'}>
          {displayShareLink}
        </Box>
      </Box>

      <Box mt="4" borderRadius="0.5rem" border="1px" borderStyle="solid" borderColor="myGray.200">
        <MyImage src={img} borderRadius="0.5rem" alt="" />
      </Box>
    </>
  );
};

function ShowShareLinkModal({
  shareLink,
  onClose,
  img,
  defaultDomain,
  showCustomDomainSelector
}: ShowShareLinkModalProps) {
  const { t } = useTranslation();

  return (
    <MyModal size="md" onClose={onClose} title={t('publish:show_share_link_modal_title')}>
      <ShareLinkContainer
        shareLink={shareLink}
        img={img}
        defaultDomain={defaultDomain}
        showCustomDomainSelector={showCustomDomainSelector}
      />
    </MyModal>
  );
}

export default ShowShareLinkModal;
