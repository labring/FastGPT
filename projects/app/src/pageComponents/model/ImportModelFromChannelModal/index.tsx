import { Box } from '@chakra-ui/react';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import type { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import type {
  AIModelDataType,
  AIModelDocumentDataType
} from '@fastgpt/global/core/ai/model/schema';
import type { ModelProviderItemType } from '@fastgpt/global/core/ai/model/provider';
import type {
  CreateModelData,
  ModelChannelSummary
} from '@fastgpt/global/openapi/core/ai/model/api';
import { useRef, useState } from 'react';
import ImportResultsStep from './ImportResultsStep';
import ModelPreviewStep from './ModelPreviewStep';
import SelectChannelStep from './SelectChannelStep';

type ImportFlowState = {
  step: 'select' | 'preview' | 'results';
  channelId: number | '';
  models?: CreateModelData[];
};

const ImportModelFromChannelModal = ({
  channelType,
  channels,
  installedModels,
  providers,
  createModelData,
  onSuccess,
  onClose
}: {
  channelType: ChannelType;
  channels: ModelChannelSummary[];
  installedModels: Pick<AIModelDataType, 'model'>[];
  providers: ModelProviderItemType[];
  createModelData: (type: ModelTypeEnum) => AIModelDocumentDataType;
  onSuccess: () => Promise<void>;
  onClose: () => void;
}) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const [submitting, setSubmitting] = useState(false);
  const [flow, setFlow] = useState<ImportFlowState>({ step: 'select', channelId: '' });
  const titleRef = useRef<HTMLSpanElement>(null);
  const channel = channels.find((item) => item.id === flow.channelId);

  // 进入预览前把焦点移到常驻标题，步骤按钮卸载时焦点继续留在弹窗内。
  const focusModalTitle = () => titleRef.current?.focus({ preventScroll: true });

  return (
    <MyModal
      isOpen
      onClose={submitting ? undefined : onClose}
      closeOnOverlayClick={false}
      closeOnEsc={false}
      title={
        <span ref={titleRef} tabIndex={-1}>
          {t('config_model:channel_import_import_step')}
        </span>
      }
      w="1080px"
      h="min(760px, calc(100vh - 32px))"
      maxW="calc(100vw - 24px)"
      bodyStyles={{ overflow: 'hidden', p: 0 }}
    >
      {flow.step === 'select' && (
        <SelectChannelStep
          channelType={channelType}
          channelId={flow.channelId}
          onChannelChange={(channelId) => setFlow({ step: 'select', channelId })}
          channels={channels}
          onSubmit={(channelId) => {
            focusModalTitle();
            setFlow({ step: 'preview', channelId });
          }}
        />
      )}
      {flow.step !== 'select' && flow.channelId !== '' && (
        <Box display={flow.step === 'preview' ? 'block' : 'none'} h="100%" minH={0}>
          <ModelPreviewStep
            channelType={channelType}
            channelId={flow.channelId}
            channel={channel}
            installedModels={installedModels}
            providers={providers}
            createModelData={createModelData}
            onPresetsUpdated={onSuccess}
            onSubmit={(models) => setFlow((current) => ({ ...current, step: 'results', models }))}
            onPrevious={() => setFlow((current) => ({ ...current, step: 'select' }))}
          />
        </Box>
      )}
      {flow.step === 'results' && flow.channelId !== '' && flow.models && (
        <ImportResultsStep
          channelType={channelType}
          channelId={flow.channelId}
          channel={channel}
          models={flow.models}
          onSubmittingChange={setSubmitting}
          onPrevious={() => {
            focusModalTitle();
            setFlow((current) => ({ ...current, step: 'preview' }));
          }}
          onRefresh={onSuccess}
          onImportSuccess={() => {
            onClose();
            toast({ status: 'success', title: t('common:import_success') });
          }}
        />
      )}
    </MyModal>
  );
};

export default ImportModelFromChannelModal;
