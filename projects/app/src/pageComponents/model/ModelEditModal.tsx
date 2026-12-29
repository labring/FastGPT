import { defaultChannel } from '@fastgpt/global/core/ai/model/channel';
import { Button } from '@chakra-ui/react';
import type { ModelProviderItemType } from '@fastgpt/global/core/ai/model/provider';
import type { ModelConfigListItem } from '@fastgpt/global/openapi/core/ai/model/api';
import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import dynamic from 'next/dynamic';
import ModelConfigForm from './ModelConfigForm';
import ModelLinkedChannels from './ModelLinkedChannels';
import { useModelEditWorkflow } from './useModelEditWorkflow';

const EditChannelModal = dynamic(() => import('./Channel/EditChannelModal'), { ssr: false });
const ModelChannelModal = dynamic(() => import('./ModelChannelModal'), { ssr: false });

const formId = 'system-model-edit-form';

/** 编辑弹窗只持有稳定 modelId，参数字段统一交给通用表单渲染和校验。 */
const ModelEditModal = ({
  model,
  providers,
  channelType,
  onSuccess,
  onClose
}: {
  model: ModelConfigListItem;
  providers: ModelProviderItemType[];
  channelType: ChannelType;
  onSuccess: () => void | Promise<void>;
  onClose: () => void;
}) => {
  const {
    t,
    detail,
    loadingModelData,
    submitting,
    setSubmitting,
    draftModel,
    setDraftModel,
    modelFormGetValuesRef,
    selectedChannelIds,
    showCreateChannel,
    setShowCreateChannel,
    showAssociateChannel,
    setShowAssociateChannel,
    editingChannel,
    setEditingChannel,
    loadingEditChannelId,
    openEditChannel,
    refreshChannelBindings,
    goToChannelManagement,
    testModelChannel,
    testingChannelIds,
    setIsFormDirty,
    submitModel,
    removeChannel,
    associateChannels,
    LeaveConfirmModal
  } = useModelEditWorkflow({ model, channelType, onSuccess, onClose });

  return (
    <>
      <MyModal
        title={t('config_model:model.edit_model')}
        isOpen
        isLoading={loadingModelData}
        onClose={onClose}
        maxW="calc(100vw - 32px)"
        w="900px"
        h="100%"
        footerStyles={{ display: 'flex', w: 'full' }}
        footer={
          <>
            <Button variant="whiteBase" size="md" onClick={onClose}>
              {t('common:Cancel')}
            </Button>
            <Button
              size="md"
              type="submit"
              form={formId}
              isDisabled={!detail}
              isLoading={submitting}
            >
              {t('common:Confirm')}
            </Button>
          </>
        }
      >
        {detail && (
          <ModelConfigForm
            isEditing
            getValuesRef={modelFormGetValuesRef}
            formId={formId}
            channelType={channelType}
            modelData={(() => {
              const {
                modelId: _modelId,
                avatar: _avatar,
                tmbId: _tmbId,
                teamId: _teamId,
                ...documentData
              } = detail.model;
              return documentData;
            })()}
            providers={providers}
            channelSection={{
              title: t('config_model:associated_channels', {
                count: detail.channels.filter((channel) => selectedChannelIds.has(channel.id))
                  .length
              }),
              content: (
                <ModelLinkedChannels
                  channels={detail.channels}
                  selectedIds={selectedChannelIds}
                  onCreate={() => setShowCreateChannel(true)}
                  onAssociate={() => setShowAssociateChannel(true)}
                  onManage={goToChannelManagement}
                  onTest={(channelId) => void testModelChannel(channelId)}
                  testingChannelIds={testingChannelIds}
                  onEdit={(channelId) => void openEditChannel(channelId)}
                  editingChannelId={loadingEditChannelId}
                  onRemove={(channelId) => void removeChannel(channelId)}
                />
              )
            }}
            onSubmittingChange={setSubmitting}
            onModelChange={setDraftModel}
            onDirtyChange={setIsFormDirty}
            onSuccess={() => {
              onClose();
              onSuccess();
            }}
            onSubmit={submitModel}
          />
        )}
      </MyModal>

      {detail && showAssociateChannel && (
        <ModelChannelModal
          models={[
            {
              model: draftModel.trim() || detail.model.model,
              getModelData: () => modelFormGetValuesRef.current?.(),
              avatar: detail.model.avatar
            }
          ]}
          channels={detail.channels}
          channelType={channelType}
          selectedChannelIds={[...selectedChannelIds]}
          onConfirm={(channelIds) => associateChannels(channelIds)}
          onClose={() => setShowAssociateChannel(false)}
        />
      )}

      {detail && showCreateChannel && (
        <EditChannelModal
          defaultConfig={{
            ...defaultChannel,
            models: [draftModel.trim() || detail.model.model]
          }}
          fixedModel={{
            model: draftModel.trim() || detail.model.model,
            avatar: detail.model.avatar
          }}
          channelType={channelType}
          onSuccess={refreshChannelBindings}
          onClose={() => setShowCreateChannel(false)}
        />
      )}

      {editingChannel && (
        <EditChannelModal
          defaultConfig={editingChannel}
          channelType={channelType}
          onSuccess={refreshChannelBindings}
          onClose={() => setEditingChannel(undefined)}
        />
      )}

      <LeaveConfirmModal />
    </>
  );
};

export default ModelEditModal;
