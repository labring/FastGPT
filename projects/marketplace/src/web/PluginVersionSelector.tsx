import React, { useState } from 'react';
import {
  Box,
  Button,
  Flex,
  Input,
  Popover,
  PopoverBody,
  PopoverContent,
  PopoverTrigger,
  Text,
  useDisclosure
} from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { normalizePluginServerVersion } from '@fastgpt/global/sdk/fastgpt-plugin';
import MyIcon from '@fastgpt/web/components/common/Icon';

type PluginVersionSelectorProps = {
  value: string;
  legacyPluginVersion: string;
  onChange: (nextVersion: string) => void;
};

/**
 * Marketplace 官网全局「当前 plugin 服务版本」选择器：
 * 默认 '*'（全部最新）；离线场景选定或输入本机 fastgpt-plugin 版本号后，
 * 全站列表、详情、版本菜单与离线下载自动匹配该服务版本下的最高兼容包。
 */
const PluginVersionSelector = ({
  value,
  legacyPluginVersion,
  onChange
}: PluginVersionSelectorProps) => {
  const { t } = useTranslation();
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [draftVersion, setDraftVersion] = useState(value === '*' ? '' : value);
  const [invalidInput, setInvalidInput] = useState(false);

  const handleOpen = () => {
    setDraftVersion(value === '*' ? '' : value);
    setInvalidInput(false);
    onOpen();
  };

  const isFiltered = value !== '*';

  const applyCustomVersion = () => {
    const trimmed = draftVersion.trim();
    if (!trimmed || trimmed === '*') {
      onChange('*');
      onClose();
      return;
    }

    const normalized = normalizePluginServerVersion(trimmed);
    if (!normalized) {
      setInvalidInput(true);
      return;
    }

    setInvalidInput(false);
    onChange(normalized);
    onClose();
  };

  return (
    <Popover isOpen={isOpen} onOpen={handleOpen} onClose={onClose} placement={'bottom-end'} isLazy>
      <PopoverTrigger>
        <Button
          size={'sm'}
          h={'32px'}
          px={3}
          variant={'whiteBase'}
          borderColor={isFiltered ? 'primary.300' : 'myGray.200'}
          bg={isFiltered ? 'primary.50' : 'white'}
          color={isFiltered ? 'primary.700' : 'myGray.700'}
          fontSize={'xs'}
          fontWeight={'medium'}
          flexShrink={0}
          rightIcon={<MyIcon name={'core/chat/chevronDown'} w={3.5} />}
        >
          <Box as={'span'} color={'myGray.500'} mr={1.5} fontWeight={'normal'}>
            {t('marketplace:plugin_server_version_label')}:
          </Box>
          <Box as={'span'} fontFamily={isFiltered ? 'mono' : undefined}>
            {isFiltered ? `v${value}` : t('marketplace:plugin_server_version_all')}
          </Box>
        </Button>
      </PopoverTrigger>
      <PopoverContent w={'280px'} borderRadius={'md'} boxShadow={'lg'} p={0}>
        <PopoverBody p={3}>
          <Text fontSize={'xs'} color={'myGray.500'} mb={2.5}>
            {t('marketplace:plugin_server_version_desc')}
          </Text>

          <Flex direction={'column'} gap={1.5} mb={3}>
            <Button
              size={'xs'}
              h={'30px'}
              justifyContent={'space-between'}
              variant={value === '*' ? 'primaryGhost' : 'whiteBase'}
              onClick={() => {
                onChange('*');
                onClose();
              }}
            >
              <Box>{t('marketplace:plugin_server_version_all')}</Box>
              <Box fontFamily={'mono'} fontSize={'11px'} color={'myGray.500'}>
                *
              </Box>
            </Button>
            <Button
              size={'xs'}
              h={'30px'}
              justifyContent={'space-between'}
              variant={value === legacyPluginVersion ? 'primaryGhost' : 'whiteBase'}
              onClick={() => {
                onChange(legacyPluginVersion);
                onClose();
              }}
            >
              <Box>{t('marketplace:plugin_server_version_legacy_preset')}</Box>
              <Box fontFamily={'mono'} fontSize={'11px'} color={'myGray.500'}>
                v{legacyPluginVersion}
              </Box>
            </Button>
          </Flex>

          <Flex gap={1.5}>
            <Input
              size={'xs'}
              h={'30px'}
              borderRadius={'sm'}
              fontFamily={'mono'}
              placeholder={t('marketplace:plugin_server_version_placeholder')}
              value={draftVersion}
              isInvalid={invalidInput}
              onChange={(e) => {
                setDraftVersion(e.target.value);
                if (invalidInput) setInvalidInput(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  applyCustomVersion();
                }
              }}
            />
            <Button size={'xs'} h={'30px'} px={3} variant={'primary'} onClick={applyCustomVersion}>
              {t('common:Confirm')}
            </Button>
          </Flex>
          {invalidInput && (
            <Text mt={1.5} fontSize={'11px'} color={'red.600'}>
              {t('marketplace:plugin_server_version_invalid')}
            </Text>
          )}
        </PopoverBody>
      </PopoverContent>
    </Popover>
  );
};

export default PluginVersionSelector;
