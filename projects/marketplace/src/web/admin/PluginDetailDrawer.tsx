import React, { useMemo, useState } from 'react';
import {
  Box,
  Button,
  Code,
  Drawer,
  DrawerBody,
  DrawerCloseButton,
  DrawerContent,
  DrawerHeader,
  DrawerOverlay,
  Flex,
  Grid,
  Link,
  Select,
  Skeleton,
  SkeletonText,
  Tab,
  TabList,
  TabPanel,
  TabPanels,
  Table,
  TableContainer,
  Tabs,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tr,
  VStack
} from '@chakra-ui/react';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import type { SystemPluginToolTagType } from '@fastgpt/global/core/plugin/type';
import {
  MarketplaceCommunitySource,
  MarketplaceOfficialSource
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type {
  AdminPluginDetailResponse,
  AdminPluginListItem,
  AdminPluginType,
  AdminPluginVersionSummary
} from '@/global/admin/type';
import { isPlainRecord, parseStringArray } from '@/global/admin/utils';
import type { DeleteVersionTarget } from './DeleteVersionModal';
import DownloadChart from './DownloadChart';
import SchemaInspector from './SchemaInspector';
import {
  extractAllLocaleEntries,
  extractChildTools,
  extractLocalizedText,
  formatBytes,
  formatDateTime,
  formatNumber,
  getSafeHttpUrl
} from './utils';

type PluginDetailDrawerProps = {
  isOpen: boolean;
  selectedVersion?: string;
  summaryItem: AdminPluginListItem | null;
  detail: AdminPluginDetailResponse | null;
  isLoading: boolean;
  errorMessage?: string | null;
  toolTags: SystemPluginToolTagType[];
  onClose: () => void;
  onSelectVersion: (version: string) => void;
  onRequestDeleteVersion: (target: DeleteVersionTarget) => void;
  onCopy: (text: string, label: string) => void;
};

const MetaTile = ({
  label,
  value,
  subValue
}: {
  label: string;
  value: React.ReactNode;
  subValue?: string;
}) => (
  <Box
    px={3}
    py={2.5}
    bg={'myGray.50'}
    border={'1px solid'}
    borderColor={'myGray.150'}
    borderRadius={'md'}
  >
    <Text fontSize={'11px'} color={'myGray.500'} mb={0.5}>
      {label}
    </Text>
    <Box
      fontSize={'sm'}
      fontWeight={'semibold'}
      color={'myGray.900'}
      sx={{ fontVariantNumeric: 'tabular-nums' }}
    >
      {value}
    </Box>
    {subValue && (
      <Text
        fontSize={'11px'}
        color={'myGray.500'}
        mt={0.5}
        sx={{ fontVariantNumeric: 'tabular-nums' }}
      >
        {subValue}
      </Text>
    )}
  </Box>
);

const getTrimmedString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

const SafeExternalLink = ({ url, label }: { url?: string; label?: string }) => {
  const trimmedUrl = getTrimmedString(url);
  if (!trimmedUrl) {
    return <Text color={'myGray.400'}>-</Text>;
  }

  const safeHref = getSafeHttpUrl(trimmedUrl);
  if (!safeHref) {
    return (
      <MyTooltip label={`已拦截非 HTTP(S) 链接：${trimmedUrl}`}>
        <Text color={'red.500'} fontFamily={'mono'} isTruncated maxW={'260px'}>
          {trimmedUrl}
        </Text>
      </MyTooltip>
    );
  }

  const displayLabel = getTrimmedString(label) ?? trimmedUrl;
  return (
    <MyTooltip label={trimmedUrl} showOnlyWhenOverflow={displayLabel === trimmedUrl}>
      <Link href={safeHref} isExternal color={'primary.600'} isTruncated maxW={'260px'}>
        {displayLabel}
      </Link>
    </MyTooltip>
  );
};

const VersionsTable = ({
  pluginId,
  pluginName,
  pluginType,
  versions,
  selectedVersion,
  latestVersion,
  onSelectVersion,
  onRequestDeleteVersion,
  onCopy
}: {
  pluginId: string;
  pluginName: string;
  pluginType: AdminPluginType;
  versions: AdminPluginVersionSummary[];
  selectedVersion: string;
  latestVersion: string;
  onSelectVersion: (version: string) => void;
  onRequestDeleteVersion: (target: DeleteVersionTarget) => void;
  onCopy: (text: string, label: string) => void;
}) => (
  <Box border={'1px solid'} borderColor={'myGray.200'} borderRadius={'md'} overflow={'hidden'}>
    <TableContainer>
      <Table size={'sm'} variant={'simple'}>
        <Thead bg={'myGray.50'}>
          <Tr>
            <Th textTransform={'none'}>版本号</Th>
            <Th textTransform={'none'}>来源</Th>
            <Th textTransform={'none'}>ETag</Th>
            <Th textTransform={'none'}>更新时间</Th>
            <Th textTransform={'none'} isNumeric>
              操作
            </Th>
          </Tr>
        </Thead>
        <Tbody>
          {versions.map((ver) => {
            const isSelected = ver.version === selectedVersion;
            const isLatest = ver.version === latestVersion;
            return (
              <Tr key={`${ver.source}:${ver.version}`} bg={isSelected ? 'primary.50' : 'white'}>
                <Td>
                  <Flex alignItems={'center'} gap={1.5}>
                    <Code fontSize={'xs'} fontWeight={'semibold'}>
                      v{ver.version}
                    </Code>
                    {isLatest && (
                      <MyTag colorSchema={'blue'} type={'borderFill'}>
                        最新
                      </MyTag>
                    )}
                    {isSelected && (
                      <MyTag colorSchema={'green'} type={'borderFill'}>
                        当前查看
                      </MyTag>
                    )}
                  </Flex>
                </Td>
                <Td>
                  <MyTag
                    colorSchema={ver.source === MarketplaceCommunitySource ? 'green' : 'gray'}
                    type={'borderFill'}
                  >
                    {ver.source}
                  </MyTag>
                </Td>
                <Td maxW={'180px'}>
                  <Flex alignItems={'center'} gap={1}>
                    <MyTooltip label={ver.etag} showOnlyWhenOverflow>
                      <Text
                        fontFamily={'mono'}
                        fontSize={'xs'}
                        color={'myGray.600'}
                        isTruncated
                        maxW={'130px'}
                      >
                        {ver.etag}
                      </Text>
                    </MyTooltip>
                    <Button
                      size={'xs'}
                      variant={'ghost'}
                      px={1}
                      minW={'auto'}
                      aria-label={`复制版本 ${ver.version} ETag`}
                      onClick={() => onCopy(ver.etag, `v${ver.version} ETag`)}
                    >
                      <MyIcon name={'copy'} w={'12px'} color={'myGray.500'} />
                    </Button>
                  </Flex>
                </Td>
                <Td fontSize={'xs'} color={'myGray.600'} whiteSpace={'nowrap'}>
                  <Text>{formatDateTime(ver.updateTime)}</Text>
                  <Text fontSize={'11px'} color={'myGray.400'}>
                    创建 {formatDateTime(ver.createTime)}
                  </Text>
                </Td>
                <Td isNumeric whiteSpace={'nowrap'}>
                  <Flex justifyContent={'flex-end'} gap={1.5}>
                    <Button
                      size={'xs'}
                      variant={isSelected ? 'primary' : 'whiteBase'}
                      isDisabled={isSelected}
                      onClick={() => onSelectVersion(ver.version)}
                    >
                      {isSelected ? '查看中' : '查看'}
                    </Button>
                    <Button
                      size={'xs'}
                      variant={'whiteDanger'}
                      onClick={() =>
                        onRequestDeleteVersion({
                          pluginId,
                          pluginName,
                          version: ver.version,
                          source: ver.source,
                          type: pluginType,
                          etag: ver.etag,
                          totalVersions: versions.length,
                          isLatest
                        })
                      }
                    >
                      删除
                    </Button>
                  </Flex>
                </Td>
              </Tr>
            );
          })}
        </Tbody>
      </Table>
    </TableContainer>
  </Box>
);

const ManifestUnavailableCard = ({
  version,
  errorMessage,
  versionMeta
}: {
  version: string;
  errorMessage?: string;
  versionMeta?: AdminPluginVersionSummary;
}) => (
  <Box
    p={4}
    borderRadius={'md'}
    bg={'orange.50'}
    border={'1px solid'}
    borderColor={'orange.200'}
    color={'orange.900'}
    fontSize={'xs'}
  >
    <Text fontWeight={'semibold'} mb={1.5}>
      v{version} 的 S3 Manifest 读取失败
    </Text>
    <Text color={'orange.800'} mb={versionMeta ? 3 : 0}>
      {errorMessage || '无法读取该版本的 manifest 内容，可切换到其他版本或直接删除此损坏版本。'}
    </Text>
    {versionMeta && (
      <VStack align={'stretch'} spacing={1} fontFamily={'mono'} color={'orange.900'}>
        <Text>source: {versionMeta.source}</Text>
        <Text>etag: {versionMeta.etag}</Text>
        {versionMeta.filename && <Text>filename: {versionMeta.filename}</Text>}
      </VStack>
    )}
  </Box>
);

/**
 * 管理台插件详情抽屉：展示插件多语言元信息、所有版本、子工具与 Schema、下载趋势及原始 Manifest JSON。
 */
const PluginDetailDrawer = ({
  isOpen,
  selectedVersion,
  summaryItem,
  detail,
  isLoading,
  errorMessage,
  toolTags,
  onClose,
  onSelectVersion,
  onRequestDeleteVersion,
  onCopy
}: PluginDetailDrawerProps) => {
  const [expandedChildState, setExpandedChildState] = useState<{
    contextKey: string;
    childId: string;
  } | null>(null);

  const tagNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const tag of toolTags) {
      map.set(tag.tagId, extractLocalizedText({ value: tag.tagName }) || tag.tagId);
    }
    return map;
  }, [toolTags]);

  const activePluginId = detail?.pluginId ?? summaryItem?.pluginId ?? '';
  const activeType = detail?.type ?? summaryItem?.type ?? 'tool';
  const versions: AdminPluginVersionSummary[] = useMemo(
    () => detail?.versions ?? summaryItem?.versions ?? [],
    [detail?.versions, summaryItem?.versions]
  );
  const latestVersion =
    detail?.latestVersion ?? summaryItem?.latestVersion ?? versions[0]?.version ?? '';
  const activeVersion =
    selectedVersion ?? detail?.selectedVersion ?? summaryItem?.latestVersion ?? '';

  // 仅当 detail 与当前目标版本一致时展示其 manifest，防止版本切换失败或进行中时误用旧版本数据。
  const effectiveDetail = useMemo(
    () =>
      detail && (!selectedVersion || detail.selectedVersion === selectedVersion) ? detail : null,
    [detail, selectedVersion]
  );
  const manifest = effectiveDetail?.manifest ?? null;
  const manifestLoadError = effectiveDetail?.manifestLoadError;

  const activeVersionMeta = useMemo(
    () => versions.find((item) => item.version === activeVersion),
    [versions, activeVersion]
  );
  // 删除和展示来源始终以版本索引记录为准，避免 manifest 漂移导致删除参数与索引不一致。
  const activeSource =
    activeVersionMeta?.source ?? summaryItem?.source ?? MarketplaceOfficialSource;

  // 按 (type, pluginId, version) 作用域隔离展开态，切换插件或版本时无需 effect 即自动收起。
  const expandedContextKey = `${activeType}:${activePluginId}:${activeVersion}`;
  const expandedChildId =
    expandedChildState?.contextKey === expandedContextKey ? expandedChildState.childId : null;

  const tool = useMemo(() => manifest?.tool ?? {}, [manifest?.tool]);

  const displayName =
    extractLocalizedText({ value: tool.name }) ||
    (summaryItem ? extractLocalizedText({ value: summaryItem.name }) : '') ||
    activePluginId;

  const displayIcon = (typeof tool.icon === 'string' && tool.icon) || summaryItem?.icon || '';

  const nameLocales = useMemo(() => extractAllLocaleEntries(tool.name), [tool.name]);
  const descLocales = useMemo(() => extractAllLocaleEntries(tool.description), [tool.description]);
  const versionDescLocales = useMemo(
    () => extractAllLocaleEntries(tool.versionDescription),
    [tool.versionDescription]
  );
  const childTools = useMemo(
    () => (activeType === 'tool' ? extractChildTools(tool) : []),
    [activeType, tool]
  );
  const permissions = useMemo(() => parseStringArray(tool.permission), [tool.permission]);
  const tags = useMemo(() => parseStringArray(tool.tags), [tool.tags]);

  const moderationMeta = useMemo(() => (isPlainRecord(tool.meta) ? tool.meta : undefined), [tool]);
  const moderationProvider = getTrimmedString(moderationMeta?.provider);
  const moderationDocUrl = getTrimmedString(moderationMeta?.docUrl);
  const extraModerationMeta = useMemo(() => {
    if (!moderationMeta) return undefined;
    const entries = Object.entries(moderationMeta).filter(
      ([key]) => key !== 'provider' && key !== 'docUrl'
    );
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }, [moderationMeta]);

  const rawManifestJson = useMemo(
    () => (manifest ? JSON.stringify(manifest, null, 2) : ''),
    [manifest]
  );

  const safeDownloadUrl = getSafeHttpUrl(manifest?.downloadUrl);
  const canDeleteCurrentVersion = Boolean(
    activePluginId && activeVersion && activeVersionMeta && !isLoading
  );

  const handleDeleteCurrentVersion = () => {
    if (!canDeleteCurrentVersion || !activeVersionMeta) return;
    onRequestDeleteVersion({
      pluginId: activePluginId,
      pluginName: displayName,
      version: activeVersionMeta.version,
      source: activeVersionMeta.source,
      type: activeType,
      etag: activeVersionMeta.etag,
      totalVersions: versions.length,
      isLatest: activeVersionMeta.version === latestVersion
    });
  };

  const activeDaysCount = useMemo(
    () => (effectiveDetail?.downloads.daily ?? []).filter((point) => point.count > 0).length,
    [effectiveDetail?.downloads.daily]
  );

  const repoUrl = getTrimmedString(tool.repoUrl);
  const tutorialUrl = getTrimmedString(tool.tutorialUrl);
  const author = getTrimmedString(tool.author) ?? summaryItem?.author;
  const courseUrl = getTrimmedString(tool.courseUrl);

  return (
    <Drawer isOpen={isOpen} placement={'right'} onClose={onClose} size={'xl'}>
      <DrawerOverlay />
      <DrawerContent maxW={'900px'} bg={'white'}>
        <DrawerCloseButton top={4} right={4} />

        <DrawerHeader
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
          bg={'#FAFBFC'}
          py={4}
          pr={12}
        >
          <Flex
            alignItems={'flex-start'}
            justifyContent={'space-between'}
            gap={4}
            flexWrap={'wrap'}
          >
            <Flex alignItems={'center'} gap={3} minW={0} flex={1}>
              <Avatar src={displayIcon} w={'40px'} h={'40px'} borderRadius={'8px'} flexShrink={0} />
              <Box minW={0} flex={1}>
                <Flex alignItems={'center'} gap={2} flexWrap={'wrap'}>
                  <MyTooltip label={displayName} showOnlyWhenOverflow>
                    <Text
                      fontSize={'lg'}
                      fontWeight={'semibold'}
                      color={'myGray.900'}
                      isTruncated
                      maxW={'380px'}
                    >
                      {displayName}
                    </Text>
                  </MyTooltip>
                  <MyTag
                    colorSchema={activeType === 'moderation' ? 'purple' : 'blue'}
                    type={'borderFill'}
                  >
                    {activeType === 'moderation' ? '内容审核' : '系统工具'}
                  </MyTag>
                  <MyTag
                    colorSchema={activeSource === MarketplaceCommunitySource ? 'green' : 'gray'}
                    type={'borderFill'}
                  >
                    {activeSource}
                  </MyTag>
                  {childTools.length > 0 && (
                    <MyTag colorSchema={'cyan'} type={'borderFill'}>
                      工具集 · {childTools.length} 子工具
                    </MyTag>
                  )}
                </Flex>

                <Flex alignItems={'center'} gap={2} mt={1} flexWrap={'wrap'}>
                  <Code fontSize={'xs'} px={1.5} py={0.5}>
                    {activePluginId}
                  </Code>
                  <Button
                    size={'xs'}
                    variant={'ghost'}
                    h={'22px'}
                    px={1.5}
                    leftIcon={<MyIcon name={'copy'} w={'12px'} />}
                    onClick={() => onCopy(activePluginId, '插件 ID')}
                  >
                    复制 ID
                  </Button>
                </Flex>
              </Box>
            </Flex>

            <Flex alignItems={'center'} gap={2} flexShrink={0}>
              {versions.length > 0 && (
                <Select
                  size={'sm'}
                  w={'175px'}
                  bg={'white'}
                  fontFamily={'mono'}
                  fontSize={'xs'}
                  value={activeVersion}
                  aria-label={'选择查看的插件版本'}
                  onChange={(e) => onSelectVersion(e.target.value)}
                >
                  {versions.map((ver) => (
                    <option key={`${ver.source}:${ver.version}`} value={ver.version}>
                      v{ver.version}
                      {ver.version === latestVersion ? ' (最新)' : ''} [{ver.source}]
                    </option>
                  ))}
                </Select>
              )}

              {safeDownloadUrl && (
                <Button
                  as={'a'}
                  href={safeDownloadUrl}
                  target={'_blank'}
                  rel={'noopener noreferrer'}
                  size={'sm'}
                  variant={'whiteBase'}
                  leftIcon={<MyIcon name={'common/download'} w={'14px'} />}
                >
                  下载 .pkg
                </Button>
              )}

              <Button
                size={'sm'}
                variant={'dangerFill'}
                leftIcon={<MyIcon name={'delete'} w={'14px'} />}
                isDisabled={!canDeleteCurrentVersion}
                onClick={handleDeleteCurrentVersion}
              >
                删除此版本
              </Button>
            </Flex>
          </Flex>
        </DrawerHeader>

        <DrawerBody py={5} px={6} overflowY={'auto'}>
          {errorMessage ? (
            <VStack align={'stretch'} spacing={4}>
              <Box
                p={4}
                borderRadius={'md'}
                bg={'red.50'}
                border={'1px solid'}
                borderColor={'red.200'}
                color={'red.700'}
                fontSize={'sm'}
              >
                加载插件详情失败：{errorMessage}
              </Box>
              {versions.length > 0 && activePluginId && (
                <Box>
                  <Text fontSize={'sm'} fontWeight={'semibold'} color={'myGray.900'} mb={2.5}>
                    已索引版本列表（可切换或删除损坏版本）
                  </Text>
                  <VersionsTable
                    pluginId={activePluginId}
                    pluginName={displayName}
                    pluginType={activeType}
                    versions={versions}
                    selectedVersion={activeVersion}
                    latestVersion={latestVersion}
                    onSelectVersion={onSelectVersion}
                    onRequestDeleteVersion={onRequestDeleteVersion}
                    onCopy={onCopy}
                  />
                </Box>
              )}
            </VStack>
          ) : isLoading && !effectiveDetail ? (
            <VStack align={'stretch'} spacing={4}>
              <Grid templateColumns={'repeat(4, 1fr)'} gap={3}>
                <Skeleton h={'62px'} borderRadius={'md'} />
                <Skeleton h={'62px'} borderRadius={'md'} />
                <Skeleton h={'62px'} borderRadius={'md'} />
                <Skeleton h={'62px'} borderRadius={'md'} />
              </Grid>
              <Skeleton h={'36px'} w={'360px'} borderRadius={'md'} />
              <SkeletonText noOfLines={8} spacing={3} skeletonHeight={3} />
            </VStack>
          ) : effectiveDetail ? (
            <VStack align={'stretch'} spacing={5}>
              {manifestLoadError && (
                <Box
                  p={3.5}
                  borderRadius={'md'}
                  bg={'orange.50'}
                  border={'1px solid'}
                  borderColor={'orange.200'}
                  color={'orange.800'}
                  fontSize={'xs'}
                >
                  当前版本 Manifest 加载失败（{manifestLoadError}
                  ），已降级展示版本索引与下载统计，仍可在版本管理中切换版本或删除该版本。
                </Box>
              )}

              <Grid templateColumns={['repeat(2, 1fr)', 'repeat(4, 1fr)']} gap={3}>
                <MetaTile
                  label={'累计下载量'}
                  value={formatNumber(effectiveDetail.downloads.total)}
                  subValue={`7d +${formatNumber(effectiveDetail.downloads.last7d)} · 30d +${formatNumber(effectiveDetail.downloads.last30d)}`}
                />
                <MetaTile
                  label={'当前查看版本'}
                  value={
                    <Flex alignItems={'center'} gap={1.5}>
                      <Text fontFamily={'mono'}>v{effectiveDetail.selectedVersion}</Text>
                      {effectiveDetail.selectedVersion === effectiveDetail.latestVersion && (
                        <MyTag colorSchema={'blue'} type={'borderFill'}>
                          latest
                        </MyTag>
                      )}
                    </Flex>
                  }
                  subValue={`共 ${effectiveDetail.versions.length} 个已发布版本`}
                />
                <MetaTile
                  label={'插件包大小'}
                  value={manifest ? formatBytes(manifest.size) : '-'}
                  subValue={`来源: ${activeSource}`}
                />
                <MetaTile
                  label={'最近更新时间'}
                  value={formatDateTime(
                    manifest?.updateTime ?? activeVersionMeta?.updateTime ?? ''
                  )}
                  subValue={`创建: ${formatDateTime(manifest?.createTime ?? activeVersionMeta?.createTime ?? '')}`}
                />
              </Grid>

              <Tabs colorScheme={'blue'} size={'sm'} variant={'line'} isLazy>
                <TabList borderBottomColor={'myGray.200'} gap={1}>
                  <Tab fontWeight={'medium'}>概览与元信息</Tab>
                  <Tab fontWeight={'medium'}>
                    版本管理
                    <Box
                      as={'span'}
                      ml={1.5}
                      px={1.5}
                      py={0.5}
                      fontSize={'11px'}
                      borderRadius={'full'}
                      bg={'myGray.100'}
                      color={'myGray.700'}
                    >
                      {effectiveDetail.versions.length}
                    </Box>
                  </Tab>
                  <Tab fontWeight={'medium'}>
                    内容与 Schema
                    {childTools.length > 0 && (
                      <Box
                        as={'span'}
                        ml={1.5}
                        px={1.5}
                        py={0.5}
                        fontSize={'11px'}
                        borderRadius={'full'}
                        bg={'primary.50'}
                        color={'primary.600'}
                      >
                        {childTools.length}
                      </Box>
                    )}
                  </Tab>
                  <Tab fontWeight={'medium'}>下载统计</Tab>
                  <Tab fontWeight={'medium'}>原始 Manifest</Tab>
                </TabList>

                <TabPanels pt={4}>
                  {/* Tab 1: 概览 */}
                  <TabPanel p={0}>
                    {!manifest ? (
                      <ManifestUnavailableCard
                        version={effectiveDetail.selectedVersion}
                        errorMessage={manifestLoadError}
                        versionMeta={activeVersionMeta}
                      />
                    ) : (
                      <VStack align={'stretch'} spacing={4}>
                        <Box
                          p={4}
                          border={'1px solid'}
                          borderColor={'myGray.200'}
                          borderRadius={'md'}
                        >
                          <Text fontSize={'sm'} fontWeight={'semibold'} color={'myGray.900'} mb={3}>
                            多语言名称与简介
                          </Text>
                          <VStack align={'stretch'} spacing={2.5} fontSize={'xs'}>
                            <Box>
                              <Text color={'myGray.500'} mb={1}>
                                名称 (name)
                              </Text>
                              <VStack align={'stretch'} spacing={1}>
                                {nameLocales.map((entry) => (
                                  <Flex key={entry.locale} gap={2} alignItems={'baseline'}>
                                    <Code
                                      fontSize={'11px'}
                                      flexShrink={0}
                                      minW={'52px'}
                                      textAlign={'center'}
                                    >
                                      {entry.locale}
                                    </Code>
                                    <Text color={'myGray.800'} fontWeight={'medium'}>
                                      {entry.text}
                                    </Text>
                                  </Flex>
                                ))}
                              </VStack>
                            </Box>

                            <Box pt={1}>
                              <Text color={'myGray.500'} mb={1}>
                                简介 (description)
                              </Text>
                              {descLocales.length > 0 ? (
                                <VStack align={'stretch'} spacing={1.5}>
                                  {descLocales.map((entry) => (
                                    <Flex key={entry.locale} gap={2} alignItems={'baseline'}>
                                      <Code
                                        fontSize={'11px'}
                                        flexShrink={0}
                                        minW={'52px'}
                                        textAlign={'center'}
                                      >
                                        {entry.locale}
                                      </Code>
                                      <Text color={'myGray.700'} whiteSpace={'pre-wrap'}>
                                        {entry.text}
                                      </Text>
                                    </Flex>
                                  ))}
                                </VStack>
                              ) : (
                                <Text color={'myGray.400'}>无简介</Text>
                              )}
                            </Box>

                            {versionDescLocales.length > 0 && (
                              <Box pt={1}>
                                <Text color={'myGray.500'} mb={1}>
                                  版本更新说明 (versionDescription)
                                </Text>
                                <VStack align={'stretch'} spacing={1.5}>
                                  {versionDescLocales.map((entry) => (
                                    <Flex key={entry.locale} gap={2} alignItems={'baseline'}>
                                      <Code
                                        fontSize={'11px'}
                                        flexShrink={0}
                                        minW={'52px'}
                                        textAlign={'center'}
                                      >
                                        {entry.locale}
                                      </Code>
                                      <Text color={'myGray.700'} whiteSpace={'pre-wrap'}>
                                        {entry.text}
                                      </Text>
                                    </Flex>
                                  ))}
                                </VStack>
                              </Box>
                            )}
                          </VStack>
                        </Box>

                        <Grid templateColumns={['1fr', '1fr 1fr']} gap={4}>
                          <Box
                            p={4}
                            border={'1px solid'}
                            borderColor={'myGray.200'}
                            borderRadius={'md'}
                          >
                            <Text
                              fontSize={'sm'}
                              fontWeight={'semibold'}
                              color={'myGray.900'}
                              mb={3}
                            >
                              属性与权限
                            </Text>
                            <VStack align={'stretch'} spacing={2.5} fontSize={'xs'}>
                              <Flex justifyContent={'space-between'} gap={2}>
                                <Text color={'myGray.500'}>作者 (author)</Text>
                                <Text color={'myGray.800'} fontWeight={'medium'}>
                                  {author || '-'}
                                </Text>
                              </Flex>
                              {activeType === 'moderation' && (
                                <Flex
                                  justifyContent={'space-between'}
                                  gap={2}
                                  alignItems={'center'}
                                >
                                  <Text color={'myGray.500'} flexShrink={0}>
                                    审核服务商 (meta.provider)
                                  </Text>
                                  {moderationProvider ? (
                                    <Code fontSize={'xs'}>{moderationProvider}</Code>
                                  ) : (
                                    <Text color={'myGray.400'}>-</Text>
                                  )}
                                </Flex>
                              )}
                              <Flex
                                justifyContent={'space-between'}
                                gap={2}
                                alignItems={'flex-start'}
                              >
                                <Text color={'myGray.500'} flexShrink={0}>
                                  标签 (tags)
                                </Text>
                                <Flex gap={1.5} flexWrap={'wrap'} justifyContent={'flex-end'}>
                                  {tags.length > 0 ? (
                                    tags.map((tagId) => (
                                      <MyTag key={tagId} colorSchema={'gray'} type={'borderFill'}>
                                        {tagNameMap.get(tagId) ?? tagId}
                                      </MyTag>
                                    ))
                                  ) : (
                                    <Text color={'myGray.400'}>无</Text>
                                  )}
                                </Flex>
                              </Flex>
                              <Flex
                                justifyContent={'space-between'}
                                gap={2}
                                alignItems={'flex-start'}
                              >
                                <Text color={'myGray.500'} flexShrink={0}>
                                  声明权限 (permission)
                                </Text>
                                <Flex gap={1.5} flexWrap={'wrap'} justifyContent={'flex-end'}>
                                  {permissions.length > 0 ? (
                                    permissions.map((perm) => (
                                      <MyTag key={perm} colorSchema={'yellow'} type={'borderFill'}>
                                        {perm}
                                      </MyTag>
                                    ))
                                  ) : (
                                    <Text color={'myGray.400'}>无特殊权限</Text>
                                  )}
                                </Flex>
                              </Flex>
                            </VStack>
                          </Box>

                          <Box
                            p={4}
                            border={'1px solid'}
                            borderColor={'myGray.200'}
                            borderRadius={'md'}
                          >
                            <Text
                              fontSize={'sm'}
                              fontWeight={'semibold'}
                              color={'myGray.900'}
                              mb={3}
                            >
                              外部文档与链接
                            </Text>
                            <VStack align={'stretch'} spacing={2} fontSize={'xs'}>
                              {activeType === 'moderation' && (
                                <Flex
                                  justifyContent={'space-between'}
                                  gap={2}
                                  alignItems={'center'}
                                >
                                  <Text color={'myGray.500'} flexShrink={0}>
                                    接入文档 (docUrl)
                                  </Text>
                                  <SafeExternalLink url={moderationDocUrl} />
                                </Flex>
                              )}
                              <Flex justifyContent={'space-between'} gap={2} alignItems={'center'}>
                                <Text color={'myGray.500'} flexShrink={0}>
                                  源码仓库
                                </Text>
                                <SafeExternalLink url={repoUrl} />
                              </Flex>
                              <Flex justifyContent={'space-between'} gap={2} alignItems={'center'}>
                                <Text color={'myGray.500'} flexShrink={0}>
                                  使用教程
                                </Text>
                                <SafeExternalLink url={tutorialUrl || courseUrl} />
                              </Flex>
                              <Flex justifyContent={'space-between'} gap={2} alignItems={'center'}>
                                <Text color={'myGray.500'} flexShrink={0}>
                                  README
                                </Text>
                                <SafeExternalLink url={manifest.readmeUrl} label={'打开 README'} />
                              </Flex>
                              {manifest.readmeUrls &&
                                Object.keys(manifest.readmeUrls).length > 0 && (
                                  <Box pt={1}>
                                    <Text color={'myGray.500'} mb={1}>
                                      多语言 README
                                    </Text>
                                    <Flex gap={1.5} flexWrap={'wrap'}>
                                      {Object.entries(manifest.readmeUrls).map(([lang, url]) => {
                                        const safeReadmeUrl = getSafeHttpUrl(url);
                                        if (!safeReadmeUrl) {
                                          return (
                                            <MyTooltip
                                              key={lang}
                                              label={`已拦截非 HTTP(S) 链接：${url}`}
                                            >
                                              <Box>
                                                <MyTag colorSchema={'red'} type={'borderFill'}>
                                                  {lang} (无效链接)
                                                </MyTag>
                                              </Box>
                                            </MyTooltip>
                                          );
                                        }
                                        return (
                                          <Button
                                            key={lang}
                                            as={'a'}
                                            href={safeReadmeUrl}
                                            target={'_blank'}
                                            rel={'noopener noreferrer'}
                                            size={'xs'}
                                            variant={'whiteBase'}
                                          >
                                            {lang}
                                          </Button>
                                        );
                                      })}
                                    </Flex>
                                  </Box>
                                )}
                            </VStack>
                          </Box>
                        </Grid>

                        <Box
                          p={4}
                          border={'1px solid'}
                          borderColor={'myGray.200'}
                          borderRadius={'md'}
                        >
                          <Text fontSize={'sm'} fontWeight={'semibold'} color={'myGray.900'} mb={3}>
                            存储与包校验信息
                          </Text>
                          <VStack align={'stretch'} spacing={2} fontSize={'xs'}>
                            {[
                              { label: '文件名 (filename)', value: manifest.filename },
                              { label: 'ETag', value: manifest.etag },
                              { label: '对象存储 Key', value: manifest.downloadObjectKey },
                              { label: '下载地址', value: manifest.downloadUrl }
                            ].map((row) => (
                              <Flex
                                key={row.label}
                                alignItems={'center'}
                                justifyContent={'space-between'}
                                gap={3}
                              >
                                <Text color={'myGray.500'} flexShrink={0} w={'130px'}>
                                  {row.label}
                                </Text>
                                <MyTooltip label={row.value} showOnlyWhenOverflow>
                                  <Text
                                    flex={1}
                                    minW={0}
                                    fontFamily={'mono'}
                                    color={'myGray.800'}
                                    isTruncated
                                  >
                                    {row.value}
                                  </Text>
                                </MyTooltip>
                                <Button
                                  size={'xs'}
                                  variant={'ghost'}
                                  flexShrink={0}
                                  leftIcon={<MyIcon name={'copy'} w={'12px'} />}
                                  onClick={() => onCopy(row.value, row.label)}
                                >
                                  复制
                                </Button>
                              </Flex>
                            ))}
                          </VStack>
                        </Box>
                      </VStack>
                    )}
                  </TabPanel>

                  {/* Tab 2: 版本管理 */}
                  <TabPanel p={0}>
                    <VersionsTable
                      pluginId={effectiveDetail.pluginId}
                      pluginName={displayName}
                      pluginType={effectiveDetail.type}
                      versions={effectiveDetail.versions}
                      selectedVersion={effectiveDetail.selectedVersion}
                      latestVersion={effectiveDetail.latestVersion}
                      onSelectVersion={onSelectVersion}
                      onRequestDeleteVersion={onRequestDeleteVersion}
                      onCopy={onCopy}
                    />
                  </TabPanel>

                  {/* Tab 3: 内容与 Schema */}
                  <TabPanel p={0}>
                    {!manifest ? (
                      <ManifestUnavailableCard
                        version={effectiveDetail.selectedVersion}
                        errorMessage={manifestLoadError}
                        versionMeta={activeVersionMeta}
                      />
                    ) : (
                      <VStack align={'stretch'} spacing={4}>
                        <SchemaInspector
                          label={'密钥配置 (secretSchema)'}
                          schema={tool.secretSchema}
                          emptyText={'无需密钥'}
                          accentTagColor={'yellow'}
                          onCopy={onCopy}
                        />

                        {activeType === 'moderation' ? (
                          <VStack align={'stretch'} spacing={3}>
                            <Box
                              p={4}
                              border={'1px solid'}
                              borderColor={'myGray.200'}
                              borderRadius={'md'}
                              bg={'white'}
                            >
                              <Flex alignItems={'center'} gap={2} mb={3}>
                                <Text fontSize={'sm'} fontWeight={'semibold'} color={'myGray.900'}>
                                  内容审核配置 (meta)
                                </Text>
                                <MyTag colorSchema={'purple'} type={'borderFill'}>
                                  moderation
                                </MyTag>
                              </Flex>
                              <VStack align={'stretch'} spacing={2.5} fontSize={'xs'}>
                                <Flex
                                  justifyContent={'space-between'}
                                  gap={3}
                                  alignItems={'center'}
                                >
                                  <Text color={'myGray.500'} flexShrink={0}>
                                    审核服务商 (provider)
                                  </Text>
                                  {moderationProvider ? (
                                    <Code fontSize={'xs'}>{moderationProvider}</Code>
                                  ) : (
                                    <Text color={'myGray.400'}>未声明</Text>
                                  )}
                                </Flex>
                                <Flex
                                  justifyContent={'space-between'}
                                  gap={3}
                                  alignItems={'center'}
                                >
                                  <Text color={'myGray.500'} flexShrink={0}>
                                    接入文档 (docUrl)
                                  </Text>
                                  <SafeExternalLink url={moderationDocUrl} />
                                </Flex>
                              </VStack>
                            </Box>
                            {extraModerationMeta && (
                              <SchemaInspector
                                label={'扩展元信息 (meta)'}
                                schema={extraModerationMeta}
                                accentTagColor={'purple'}
                                onCopy={onCopy}
                              />
                            )}
                          </VStack>
                        ) : childTools.length > 0 ? (
                          <Box>
                            <Flex alignItems={'center'} justifyContent={'space-between'} mb={2.5}>
                              <Text fontSize={'sm'} fontWeight={'semibold'} color={'myGray.900'}>
                                工具集子工具列表 ({childTools.length})
                              </Text>
                              <Text fontSize={'xs'} color={'myGray.500'}>
                                点击展开每个子工具的入参 / 出参定义
                              </Text>
                            </Flex>
                            <VStack align={'stretch'} spacing={2.5}>
                              {childTools.map((child) => {
                                const childName =
                                  extractLocalizedText({ value: child.name }) || child.id;
                                const childDesc = extractLocalizedText({
                                  value: child.description
                                });
                                const isExpanded = expandedChildId === child.id;

                                return (
                                  <Box
                                    key={child.id}
                                    border={'1px solid'}
                                    borderColor={isExpanded ? 'primary.300' : 'myGray.200'}
                                    borderRadius={'md'}
                                    overflow={'hidden'}
                                  >
                                    <Button
                                      w={'full'}
                                      h={'auto'}
                                      py={3}
                                      px={3.5}
                                      variant={'unstyled'}
                                      display={'flex'}
                                      alignItems={'center'}
                                      justifyContent={'space-between'}
                                      gap={3}
                                      bg={isExpanded ? 'primary.50' : 'white'}
                                      _hover={{ bg: isExpanded ? 'primary.50' : 'myGray.50' }}
                                      textAlign={'left'}
                                      onClick={() =>
                                        setExpandedChildState((prev) =>
                                          prev?.contextKey === expandedContextKey &&
                                          prev.childId === child.id
                                            ? null
                                            : { contextKey: expandedContextKey, childId: child.id }
                                        )
                                      }
                                    >
                                      <Flex alignItems={'center'} gap={2.5} minW={0} flex={1}>
                                        <Avatar
                                          src={child.icon || displayIcon}
                                          w={'26px'}
                                          h={'26px'}
                                          borderRadius={'6px'}
                                          flexShrink={0}
                                        />
                                        <Box minW={0} flex={1}>
                                          <Flex alignItems={'center'} gap={2} flexWrap={'wrap'}>
                                            <Text
                                              fontSize={'sm'}
                                              fontWeight={'semibold'}
                                              color={'myGray.900'}
                                            >
                                              {childName}
                                            </Text>
                                            <Code
                                              fontSize={'11px'}
                                            >{`${effectiveDetail.pluginId}/${child.id}`}</Code>
                                          </Flex>
                                          {childDesc && (
                                            <MyTooltip label={childDesc} showOnlyWhenOverflow>
                                              <Text
                                                fontSize={'xs'}
                                                color={'myGray.600'}
                                                isTruncated
                                                mt={0.5}
                                              >
                                                {childDesc}
                                              </Text>
                                            </MyTooltip>
                                          )}
                                        </Box>
                                      </Flex>
                                      <MyIcon
                                        name={
                                          isExpanded
                                            ? 'core/chat/chevronUp'
                                            : 'core/chat/chevronDown'
                                        }
                                        w={'16px'}
                                        color={'myGray.500'}
                                        flexShrink={0}
                                      />
                                    </Button>

                                    {isExpanded && (
                                      <VStack
                                        align={'stretch'}
                                        spacing={3}
                                        p={3.5}
                                        borderTop={'1px solid'}
                                        borderColor={'myGray.200'}
                                        bg={'#FAFBFC'}
                                      >
                                        <SchemaInspector
                                          label={'入参 Schema (inputSchema)'}
                                          schema={child.inputSchema}
                                          accentTagColor={'blue'}
                                          onCopy={onCopy}
                                        />
                                        <SchemaInspector
                                          label={'出参 Schema (outputSchema)'}
                                          schema={child.outputSchema}
                                          accentTagColor={'purple'}
                                          onCopy={onCopy}
                                        />
                                      </VStack>
                                    )}
                                  </Box>
                                );
                              })}
                            </VStack>
                          </Box>
                        ) : (
                          <>
                            <SchemaInspector
                              label={'入参 Schema (inputSchema)'}
                              schema={tool.inputSchema}
                              accentTagColor={'blue'}
                              onCopy={onCopy}
                            />
                            <SchemaInspector
                              label={'出参 Schema (outputSchema)'}
                              schema={tool.outputSchema}
                              accentTagColor={'purple'}
                              onCopy={onCopy}
                            />
                          </>
                        )}
                      </VStack>
                    )}
                  </TabPanel>

                  {/* Tab 4: 下载统计 */}
                  <TabPanel p={0}>
                    <VStack align={'stretch'} spacing={4}>
                      <Grid templateColumns={['1fr', 'repeat(3, 1fr)']} gap={3}>
                        <MetaTile
                          label={'历史累计下载'}
                          value={formatNumber(effectiveDetail.downloads.total)}
                          subValue={'MongoDB 聚合总计'}
                        />
                        <MetaTile
                          label={'近 7 天下载'}
                          value={formatNumber(effectiveDetail.downloads.last7d)}
                          subValue={'近 7 个自然日 (UTC)'}
                        />
                        <MetaTile
                          label={'近 30 天下载'}
                          value={formatNumber(effectiveDetail.downloads.last30d)}
                          subValue={`活跃天数 ${activeDaysCount} / ${effectiveDetail.downloads.daily.length} 天`}
                        />
                      </Grid>

                      <Box
                        p={4}
                        border={'1px solid'}
                        borderColor={'myGray.200'}
                        borderRadius={'md'}
                      >
                        <DownloadChart
                          data={effectiveDetail.downloads.daily}
                          height={180}
                          title={'近 30 天按日下载趋势'}
                          subtitle={'悬停柱条查看单日下载次数'}
                        />
                      </Box>
                    </VStack>
                  </TabPanel>

                  {/* Tab 5: 原始 Manifest */}
                  <TabPanel p={0}>
                    {!manifest ? (
                      <ManifestUnavailableCard
                        version={effectiveDetail.selectedVersion}
                        errorMessage={manifestLoadError}
                        versionMeta={activeVersionMeta}
                      />
                    ) : (
                      <VStack align={'stretch'} spacing={3}>
                        <Flex alignItems={'center'} justifyContent={'space-between'}>
                          <Text fontSize={'xs'} color={'myGray.600'}>
                            完整 S3 Manifest 记录（v{effectiveDetail.selectedVersion}）
                          </Text>
                          <Button
                            size={'xs'}
                            variant={'whiteBase'}
                            leftIcon={<MyIcon name={'copy'} w={'12px'} />}
                            onClick={() => onCopy(rawManifestJson, '原始 Manifest JSON')}
                          >
                            复制全部 JSON
                          </Button>
                        </Flex>
                        <Box
                          as={'pre'}
                          m={0}
                          p={4}
                          bg={'#0F172A'}
                          color={'#E2E8F0'}
                          borderRadius={'md'}
                          fontSize={'12px'}
                          fontFamily={'mono'}
                          overflowX={'auto'}
                          maxH={'540px'}
                        >
                          {rawManifestJson}
                        </Box>
                      </VStack>
                    )}
                  </TabPanel>
                </TabPanels>
              </Tabs>
            </VStack>
          ) : null}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
};

export default PluginDetailDrawer;
