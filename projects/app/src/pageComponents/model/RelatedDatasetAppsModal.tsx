import { useState } from 'react';
import { getReferencedApps } from '@/web/core/app/api/app';
import type { GetReferencedAppsQuery } from '@fastgpt/global/openapi/core/app/common/api';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import ModelReferenceListModal from './ModelReferenceListModal';

/** 仅展示可读取且当前发布版本引用此知识库的应用。 */
const RelatedDatasetAppsModal = ({
  datasetId,
  onClose
}: {
  datasetId: string;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();
  const [hiddenCount, setHiddenCount] = useState(0);
  const { data, isEmpty, isInitialLoading, isLoadingMore, error, fetchData, ScrollData } =
    useScrollPagination(
      async (params: GetReferencedAppsQuery, cancelToken) => {
        const result = await getReferencedApps(params, cancelToken);
        if (!cancelToken?.signal.aborted) setHiddenCount(result.hiddenCount);
        return {
          list: result.list.map(({ _id, ...app }) => ({ id: _id, ...app })),
          total: result.total ?? result.list.length
        };
      },
      {
        params: { resourceType: 'dataset', resourceId: datasetId },
        showErrorToast: false
      }
    );

  return (
    <ModelReferenceListModal
      title={t('config_model:personal_related_apps')}
      resourceType={'app'}
      list={data}
      isLoading={isInitialLoading}
      isLoadingMore={isLoadingMore}
      isEmpty={isEmpty}
      hiddenCount={hiddenCount}
      ScrollData={ScrollData}
      onRetry={error ? () => fetchData({ init: !data.length }) : undefined}
      onClose={onClose}
    />
  );
};

export default RelatedDatasetAppsModal;
