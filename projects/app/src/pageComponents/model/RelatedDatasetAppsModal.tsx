import { getReferencedApps } from '@/web/core/app/api/app';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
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
  const { data, loading, error, refresh } = useRequest(
    async () => {
      const { list, hiddenCount } = await getReferencedApps({
        resourceType: 'dataset',
        resourceId: datasetId
      });
      return { datasetId, list, hiddenCount };
    },
    { manual: false, refreshDeps: [datasetId], errorToast: '' }
  );
  const result = data?.datasetId === datasetId ? data : undefined;

  return (
    <ModelReferenceListModal
      title={t('config_model:personal_related_apps')}
      resourceType={'app'}
      list={result?.list.map(({ _id, ...app }) => ({ id: _id, ...app })) ?? []}
      isLoading={loading}
      isEmpty={result?.list.length === 0}
      hiddenCount={result?.hiddenCount}
      onRetry={error && !loading ? refresh : undefined}
      onClose={onClose}
    />
  );
};

export default RelatedDatasetAppsModal;
