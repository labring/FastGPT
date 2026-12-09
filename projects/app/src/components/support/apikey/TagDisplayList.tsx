import React from 'react';
import { Box, Flex } from '@chakra-ui/react';
import type { OpenApiTagType } from '@fastgpt/global/openapi/support/openapi/tag';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useOverflowCount } from '@fastgpt/web/hooks/useOverflowCount';

export type ApiKeyDisplayTag = Pick<OpenApiTagType, '_id' | 'name'> & {
  isAppName?: boolean;
};

const TAG_GAP_PX = 8;

const TagPill = ({
  tag,
  showFullName = false,
  showTooltip = false,
  isMeasure = false
}: {
  tag: ApiKeyDisplayTag;
  showFullName?: boolean;
  showTooltip?: boolean;
  isMeasure?: boolean;
}) => {
  const nameNode = (
    <Box
      minW={0}
      overflow={showFullName ? 'visible' : 'hidden'}
      textOverflow={showFullName ? 'clip' : 'ellipsis'}
      whiteSpace={'nowrap'}
    >
      {tag.name}
    </Box>
  );

  return (
    <Flex
      data-overflow-item={isMeasure ? 'true' : undefined}
      alignItems={'center'}
      h={5}
      px={2}
      fontSize={'11px'}
      fontWeight={'500'}
      lineHeight={'20px'}
      bg={tag.isAppName ? 'orange.50' : '#F0FBFF'}
      color={tag.isAppName ? 'orange.600' : '#0884DD'}
      borderRadius={'xs'}
      maxW={showFullName ? '260px' : '120px'}
      flexShrink={0}
      overflow={showFullName ? 'visible' : 'hidden'}
      userSelect={'none'}
    >
      {showTooltip && !showFullName ? (
        <MyTooltip label={tag.name} showOnlyWhenOverflow>
          {nameNode}
        </MyTooltip>
      ) : (
        nameNode
      )}
    </Flex>
  );
};

const OverflowBadge = ({ count, isMeasure = false }: { count: number; isMeasure?: boolean }) => (
  <Flex
    data-overflow-badge={isMeasure ? 'true' : undefined}
    alignItems={'center'}
    h={5}
    px={2}
    bg={'#1118240D'}
    borderRadius={'33px'}
    fontSize={'11px'}
    flexShrink={0}
    userSelect={'none'}
  >
    {`+${count}`}
  </Flex>
);

const ApiKeyTag = ({
  tag,
  showFullName = false
}: {
  tag: ApiKeyDisplayTag;
  showFullName?: boolean;
}) => <TagPill tag={tag} showFullName={showFullName} showTooltip />;

const TagDisplayList = ({ tags }: { tags: ApiKeyDisplayTag[] }) => {
  const { containerRef, measureRef, visibleCount } = useOverflowCount({
    itemKey: tags,
    itemCount: tags.length,
    gapPx: TAG_GAP_PX,
    minVisible: 0
  });

  const safeVisibleCount = Math.min(visibleCount, tags.length);
  const visibleTags = tags.slice(0, safeVisibleCount);
  const overflowTags = tags.slice(safeVisibleCount);

  if (tags.length === 0) {
    return null;
  }

  return (
    <Box ref={containerRef} position={'relative'} w={'100%'} minW={0} userSelect={'none'}>
      <Flex alignItems={'center'} gap={2} maxW={'100%'} minW={0} overflow={'visible'}>
        {visibleTags.map((tag) => (
          <ApiKeyTag key={tag._id} tag={tag} />
        ))}
        {overflowTags.length > 0 && (
          <MyPopover
            placement="bottom-end"
            hasArrow={false}
            offset={[2, 2]}
            w={'360px'}
            maxW={'calc(100vw - 32px)'}
            trigger={'hover'}
            Trigger={
              <Box
                data-api-key-overflow-tags
                onClick={(e) => {
                  e.stopPropagation();
                }}
              >
                <OverflowBadge count={overflowTags.length} />
              </Box>
            }
          >
            {() => (
              <Flex gap={2} p={3} flexWrap={'wrap'}>
                {overflowTags.map((tag) => (
                  <ApiKeyTag key={tag._id} tag={tag} showFullName />
                ))}
              </Flex>
            )}
          </MyPopover>
        )}
      </Flex>
      <Flex
        ref={measureRef}
        position={'absolute'}
        visibility={'hidden'}
        pointerEvents={'none'}
        h={0}
        overflow={'hidden'}
        gap={2}
      >
        {tags.map((tag) => (
          <TagPill key={tag._id} tag={tag} isMeasure />
        ))}
        <OverflowBadge count={tags.length} isMeasure />
      </Flex>
    </Box>
  );
};

export default React.memo(TagDisplayList);
