import { useModelDetail } from '@/web/core/ai/model/useModelDetail';
import { getDatasetCollectionById } from '@/web/core/dataset/api/collection';
import {
  createDatasetDataIndex,
  deleteDatasetDataIndex,
  getDatasetDataItemById,
  postInsertData2Dataset,
  putDatasetDataById,
  updateDatasetDataIndex
} from '@/web/core/dataset/api/data';
import { defaultCollectionDetail } from '@/web/core/dataset/constants';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  formatMediaChunkText,
  isMediaCollectionType,
  parseDatasetDataMediaMeta,
  splitMediaChunkText
} from '@fastgpt/global/core/dataset/utils';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { isDatasetDataEditableIndexType } from '@fastgpt/global/core/dataset/data/utils';
import type {
  DatasetCollectionTypeRead,
  DatasetDataIndexItemReadType,
  DatasetDataItemType,
  DatasetDataMediaMetaType
} from '@fastgpt/global/core/dataset/type';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useTranslation } from 'next-i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFieldArray, useForm, useWatch } from 'react-hook-form';

export type InputDataType = Pick<DatasetDataItemType, 'indexStatus' | 'indexErrorMsg'> & {
  title?: string;
  q: string;
  a: string;
  metadata?: Record<string, any>;
  imagePreivewUrl?: string;
  indexes: (Omit<DatasetDataIndexItemReadType, 'dataId'> & {
    // Backend index data id. New client-side rows do not have it until create succeeds.
    dataId?: string;
    // Stable client identity for optimistic rows and rapid edits.
    clientId: string;
    fold: boolean;
  })[];
};

export type InputDataIndexType = InputDataType['indexes'][number];

export enum TabEnum {
  chunk = 'chunk',
  qa = 'qa',
  image = 'image'
}

let indexClientId = 0;
const getIndexClientId = () => `dataset-index-${Date.now()}-${indexClientId++}`;
const clearEditingIndexDelay = 600;

const sortIndexesForDisplay = (indexes: InputDataIndexType[] = []) => {
  const getOrder = (index: InputDataIndexType) => {
    // Keep editable indexes before read-only (system and unknown) indexes.
    if (!isDatasetDataEditableIndexType(index.type)) return 1;
    return 0;
  };

  return [...indexes].sort((a, b) => getOrder(a) - getOrder(b));
};

const formatIndexesForForm = (
  indexes: DatasetDataIndexItemReadType[] = [],
  previousIndexes: InputDataIndexType[] = []
) => {
  const previousIndexMap = previousIndexes.reduce<Record<string, InputDataIndexType>>(
    (acc, index) => {
      if (index.dataId) {
        acc[index.dataId] = index;
      }
      return acc;
    },
    {}
  );

  return sortIndexesForDisplay(
    indexes.map((item) => {
      const previousIndex = item.dataId ? previousIndexMap[item.dataId] : undefined;

      return {
        ...item,
        clientId: previousIndex?.clientId || item.dataId || getIndexClientId(),
        fold: previousIndex?.fold ?? true
      };
    })
  );
};

/** 仅提交可编辑的已知人工索引，过滤系统索引与高版本未知只读索引，避免被伪装为 custom 写回。 */
export const formatIndexesForRequest = (indexes: InputDataType['indexes'] = []) =>
  indexes.flatMap((item) => {
    if (!isDatasetDataEditableIndexType(item.type) || !item.text?.trim()) {
      return [];
    }
    return [
      {
        // Strip UI-only fields before submitting to the import API.
        type: item.type,
        text: item.text.trim()
      }
    ];
  });

const formatDataForForm = (
  data: Partial<
    Pick<
      InputDataType,
      'q' | 'a' | 'imagePreivewUrl' | 'indexStatus' | 'indexErrorMsg' | 'metadata'
    >
  > & {
    indexes?: DatasetDataIndexItemReadType[];
  } = {},
  dataId?: string,
  previousIndexes?: InputDataIndexType[],
  mediaMeta?: DatasetDataMediaMetaType
): InputDataType & { dataId?: string } => {
  const splitMedia = mediaMeta ? splitMediaChunkText(data.q || '', mediaMeta) : undefined;

  return {
    ...(dataId ? { dataId } : {}),
    ...(splitMedia ? { title: splitMedia.title } : {}),
    q: splitMedia ? splitMedia.content : data.q || '',
    a: data.a || '',
    metadata: data.metadata,
    imagePreivewUrl: data.imagePreivewUrl,
    // 保存后的详情状态需随回调同步到卡片；显式 undefined 可清除旧错误信息。
    indexStatus: data.indexStatus,
    indexErrorMsg: data.indexErrorMsg,
    indexes: formatIndexesForForm(data.indexes, previousIndexes)
  };
};

const getInitialTab = ({
  collectionType,
  hasAnswer
}: {
  collectionType: DatasetCollectionTypeRead;
  hasAnswer?: boolean;
}) => {
  if (collectionType === DatasetCollectionTypeEnum.images) return TabEnum.image;
  return hasAnswer ? TabEnum.qa : TabEnum.chunk;
};

export const useInputDataModal = ({
  collectionId,
  dataId,
  defaultValue,
  onSuccess
}: {
  collectionId: string;
  dataId?: string;
  defaultValue?: { q?: string; a?: string; imagePreivewUrl?: string };
  onSuccess: (data: InputDataType & { dataId: string }) => void;
}) => {
  const { t } = useTranslation();
  const { toast } = useToast();

  const [currentTab, setCurrentTab] = useState<TabEnum>();
  const [mediaMeta, setMediaMeta] = useState<DatasetDataMediaMetaType>();
  const [deletingIndexClientId, setDeletingIndexClientId] = useState<string>();
  const [savingIndexClientIds, setSavingIndexClientIds] = useState<string[]>([]);
  const [focusIndexClientId, setFocusIndexClientId] = useState<string>();
  const [editingIndexClientId, setEditingIndexClientId] = useState<string>();

  const { register, handleSubmit, reset, control, getValues, setValue } = useForm<InputDataType>({
    shouldFocusError: false,
    defaultValues: {
      q: '',
      a: '',
      indexes: []
    }
  });
  const {
    fields: indexes,
    prepend: prependIndexes,
    remove: removeIndexes
  } = useFieldArray({
    control,
    name: 'indexes'
  });
  const watchedIndexes = useWatch({
    control,
    name: 'indexes'
  });
  const imagePreivewUrl = useWatch({
    control,
    name: 'imagePreivewUrl'
  });
  // Saved snapshot keyed by clientId, so newly-created rows can keep their UI identity.
  const savedIndexMapRef = useRef<Record<string, InputDataIndexType>>({});
  // One index can only have one create/update/delete request in flight.
  const pendingIndexClientIdsRef = useRef(new Set<string>());
  const deletingIntentClientIdsRef = useRef(new Set<string>());
  const queuedSaveIndexClientIdsRef = useRef(new Set<string>());
  const saveIndexRunnerRef = useRef<(clientId: string) => Promise<unknown>>();
  const deleteIndexRunnerRef = useRef<(clientId: string) => Promise<unknown>>();
  const clearEditingIndexTimerRef = useRef<ReturnType<typeof setTimeout>>();

  const resetSavedIndexes = useCallback((indexes: InputDataIndexType[] = []) => {
    savedIndexMapRef.current = indexes.reduce<Record<string, InputDataIndexType>>((acc, index) => {
      if (index.clientId) {
        acc[index.clientId] = index;
      }
      return acc;
    }, {});
  }, []);

  const getSuccessData = useCallback(
    (indexes: InputDataType['indexes'] = getValues().indexes || []) => {
      if (!dataId) return;

      const formData = getValues();
      if (mediaMeta) {
        const nextTitle = (formData.title ?? '').trim();
        return {
          ...formData,
          q: formatMediaChunkText({
            startTime: mediaMeta.startTime,
            endTime: mediaMeta.endTime,
            title: nextTitle,
            content: formData.q
          }),
          metadata: {
            ...(formData.metadata ?? {}),
            ...mediaMeta,
            title: nextTitle
          },
          indexes,
          dataId
        };
      }
      return {
        ...formData,
        indexes,
        dataId
      };
    },
    [dataId, getValues, mediaMeta]
  );

  const findIndexByClientId = useCallback(
    (clientId: string) => {
      return (getValues().indexes || []).findIndex((item) => item.clientId === clientId);
    },
    [getValues]
  );

  const updateIndexFold = useCallback(
    (clientId: string, fold: boolean) => {
      const currentIndex = findIndexByClientId(clientId);
      if (currentIndex < 0) return;

      const targetIndex = getValues().indexes?.[currentIndex];
      if (!targetIndex) return;

      setValue(`indexes.${currentIndex}`, {
        ...targetIndex,
        fold
      });
    },
    [findIndexByClientId, getValues, setValue]
  );

  const prependCustomIndex = useCallback(() => {
    const clientId = getIndexClientId();
    setFocusIndexClientId(clientId);
    prependIndexes({
      type: DatasetDataIndexTypeEnum.custom,
      text: '',
      clientId,
      fold: false
    });
  }, [prependIndexes]);

  const clearFocusIndexClientId = useCallback((clientId: string) => {
    setFocusIndexClientId((state) => (state === clientId ? undefined : state));
  }, []);

  const markEditingIndex = useCallback((clientId: string) => {
    if (clearEditingIndexTimerRef.current) {
      clearTimeout(clearEditingIndexTimerRef.current);
    }
    setEditingIndexClientId(clientId);
  }, []);

  const clearEditingIndex = useCallback((clientId: string) => {
    if (clearEditingIndexTimerRef.current) {
      clearTimeout(clearEditingIndexTimerRef.current);
    }
    clearEditingIndexTimerRef.current = setTimeout(() => {
      setEditingIndexClientId((state) => (state === clientId ? undefined : state));
    }, clearEditingIndexDelay);
  }, []);

  useEffect(() => {
    return () => {
      if (clearEditingIndexTimerRef.current) {
        clearTimeout(clearEditingIndexTimerRef.current);
      }
    };
  }, []);

  const refreshDataForm = useCallback(
    async (targetDataId: string, isMedia?: boolean) => {
      const currentIndexes = getValues().indexes || [];
      const latestData = await getDatasetDataItemById(targetDataId);
      const nextMediaMeta = isMedia ? parseDatasetDataMediaMeta(latestData.metadata) : undefined;
      if (isMedia) {
        setMediaMeta(nextMediaMeta);
      }
      const refreshedData = formatDataForForm(
        latestData,
        targetDataId,
        currentIndexes,
        nextMediaMeta
      ) as InputDataType & {
        dataId: string;
      };

      resetSavedIndexes(refreshedData.indexes);
      reset(refreshedData);
      return { formData: refreshedData, latestData };
    },
    [getValues, reset, resetSavedIndexes]
  );

  const { data: collection = defaultCollectionDetail, loading: initLoading } = useRequest(
    async () => {
      const [collection, dataItem] = await Promise.all([
        getDatasetCollectionById(collectionId),
        ...(dataId ? [getDatasetDataItemById(dataId)] : [])
      ]);

      // Opening another data item should not inherit optimistic state from the previous one.
      pendingIndexClientIdsRef.current.clear();
      deletingIntentClientIdsRef.current.clear();
      queuedSaveIndexClientIdsRef.current.clear();
      setDeletingIndexClientId(undefined);
      setSavingIndexClientIds([]);
      setFocusIndexClientId(undefined);
      setEditingIndexClientId(undefined);

      const initialData = dataItem || defaultValue;
      const isMedia = isMediaCollectionType(collection.type);
      const parsedMediaMeta = isMedia ? parseDatasetDataMediaMeta(dataItem?.metadata) : undefined;
      setMediaMeta(parsedMediaMeta);
      setCurrentTab(
        getInitialTab({
          collectionType: collection.type,
          hasAnswer: !isMedia && !!initialData?.a
        })
      );
      const formData = formatDataForForm(initialData, undefined, undefined, parsedMediaMeta);
      resetSavedIndexes(formData.indexes);
      reset(formData);

      return collection;
    },
    {
      manual: false,
      refreshDeps: [collectionId, dataId, defaultValue]
    }
  );

  const { model: vectorModel } = useModelDetail({
    modelId: collection.dataset.vectorModelId,
    model: collection.dataset.vectorModel,
    modelType: ModelTypeEnum.embedding
  });
  const blockMissingIndexModel = useCallback(() => {
    if (vectorModel?.isActive === true) return false;
    toast({
      title: t('app:dataset.Configure_index_model_first'),
      status: 'error'
    });
    return true;
  }, [t, toast, vectorModel?.isActive]);
  const onAddIndex = useCallback(() => {
    if (blockMissingIndexModel()) return;
    prependCustomIndex();
  }, [blockMissingIndexModel, prependCustomIndex]);

  const { runAsync: sureImportData, loading: isImporting } = useRequest(
    async (e: InputDataType) => {
      const data = { ...e };

      const postData: Parameters<typeof postInsertData2Dataset>[0] = {
        collectionId: collection._id,
        q: e.q,
        a: currentTab === TabEnum.qa ? e.a : '',
        indexes: formatIndexesForRequest(e.indexes)
      };

      const { dataIds } = await postInsertData2Dataset(postData);

      return {
        ...data,
        dataId: dataIds[0]
      };
    },
    {
      refreshDeps: [currentTab],
      successToast: t('common:dataset.data.Input Success Tip'),
      onSuccess(e) {
        reset({
          ...e,
          q: '',
          a: '',
          indexes: []
        });
        resetSavedIndexes();

        onSuccess(e);
      },
      errorToast: t('dataset:common.error.unKnow')
    }
  );

  const { runAsync: onUpdateData, loading: isUpdating } = useRequest(
    async (e: InputDataType) => {
      if (!dataId) return Promise.reject(t('common:error.unKnow'));

      const isMedia = isMediaCollectionType(collection.type) && Boolean(mediaMeta);
      const nextTitle = isMedia ? (e.title ?? '').trim() : undefined;
      const nextQ =
        isMedia && mediaMeta
          ? formatMediaChunkText({
              startTime: mediaMeta.startTime,
              endTime: mediaMeta.endTime,
              title: nextTitle,
              content: e.q
            })
          : e.q;

      const updateResult = await putDatasetDataById({
        dataId,
        q: nextQ,
        a: currentTab === TabEnum.qa ? e.a : '',
        ...(isMedia ? { title: nextTitle } : {})
      });
      const { formData: refreshedData, latestData } = await refreshDataForm(dataId, isMedia);
      return {
        ...refreshedData,
        q: updateResult.q ?? latestData.q ?? refreshedData.q,
        a: updateResult.a ?? latestData.a ?? refreshedData.a,
        ...(updateResult.metadata || latestData.metadata
          ? { metadata: updateResult.metadata ?? latestData.metadata }
          : {})
      };
    },
    {
      refreshDeps: [collection.type, currentTab, mediaMeta, refreshDataForm],
      successToast: t('common:dataset.data.Update Success Tip'),
      onSuccess(data) {
        onSuccess(data);
      }
    }
  );

  const { runAsync: onSaveIndex } = useRequest(
    async (clientId: string) => {
      if (deletingIntentClientIdsRef.current.has(clientId)) return;
      if (pendingIndexClientIdsRef.current.has(clientId)) {
        queuedSaveIndexClientIdsRef.current.add(clientId);
        return;
      }

      const currentIndex = findIndexByClientId(clientId);
      if (currentIndex < 0) return;

      const targetIndex = getValues().indexes[currentIndex];
      const text = targetIndex?.text?.trim() || '';
      const rawType = targetIndex?.type;

      // 系统索引与高版本未知索引保持只读，禁止提交为 custom 覆盖原值。
      if (!isDatasetDataEditableIndexType(rawType)) {
        return;
      }
      const type = rawType;

      if (!text) {
        if (!targetIndex?.dataId) {
          // Empty unsaved rows are local drafts, so dropping them should stay silent.
          removeIndexes(currentIndex);
        }
        return;
      }

      if (
        targetIndex?.dataId &&
        text === savedIndexMapRef.current[clientId]?.text?.trim() &&
        type === (savedIndexMapRef.current[clientId]?.type || DatasetDataIndexTypeEnum.custom)
      ) {
        return;
      }

      if (!dataId) return;
      if (blockMissingIndexModel()) return;

      pendingIndexClientIdsRef.current.add(clientId);
      setSavingIndexClientIds((prev) => (prev.includes(clientId) ? prev : [...prev, clientId]));
      let shouldSaveLatest = false;
      let saveError: unknown;
      try {
        const indexDataId = targetIndex.dataId;
        // dataId means this row exists in vector storage; otherwise create it first.
        const { index: savedIndex } = indexDataId
          ? await updateDatasetDataIndex({
              dataId,
              indexDataId,
              type,
              text
            })
          : await createDatasetDataIndex({
              dataId,
              type,
              text
            });

        const latestIndex = findIndexByClientId(clientId);
        if (latestIndex < 0) return;

        const latestTargetIndex = getValues().indexes[latestIndex];
        if (!latestTargetIndex) return;

        const savedFormIndex = {
          ...savedIndex,
          clientId,
          fold: latestTargetIndex.fold
        };
        savedIndexMapRef.current[clientId] = savedFormIndex;

        // If the user keeps typing while save is pending, keep the latest text in the form
        // but attach the backend id returned by the create request.
        const hasChangedDuringSave =
          latestTargetIndex.text?.trim() !== text ||
          (latestTargetIndex.type || DatasetDataIndexTypeEnum.custom) !== type;
        shouldSaveLatest =
          hasChangedDuringSave || queuedSaveIndexClientIdsRef.current.has(clientId);
        queuedSaveIndexClientIdsRef.current.delete(clientId);
        const nextFormIndex = hasChangedDuringSave
          ? {
              ...latestTargetIndex,
              dataId: savedIndex.dataId
            }
          : savedFormIndex;
        const currentIndexes = getValues().indexes || [];
        const nextIndexes = currentIndexes.map((item, i) =>
          i === latestIndex ? nextFormIndex : item
        );

        setValue(`indexes.${latestIndex}`, nextFormIndex);

        const successData = getSuccessData(nextIndexes);
        if (successData) {
          onSuccess(successData);
        }
        if (!shouldSaveLatest) {
          toast({
            title: t('common:save_success'),
            status: 'success'
          });
        }
      } catch (error) {
        saveError = error;
      } finally {
        pendingIndexClientIdsRef.current.delete(clientId);
        setSavingIndexClientIds((prev) => prev.filter((id) => id !== clientId));
      }

      if (deletingIntentClientIdsRef.current.has(clientId)) {
        await deleteIndexRunnerRef.current?.(clientId);
        return;
      }

      if (saveError) {
        return Promise.reject(saveError);
      }

      if (shouldSaveLatest) {
        await saveIndexRunnerRef.current?.(clientId);
      }
    },
    {
      refreshDeps: [
        dataId,
        findIndexByClientId,
        getSuccessData,
        getValues,
        removeIndexes,
        setValue,
        blockMissingIndexModel,
        t,
        toast
      ]
    }
  );

  useEffect(() => {
    saveIndexRunnerRef.current = onSaveIndex;
  }, [onSaveIndex]);

  const markDeletingIndex = useCallback((clientId: string) => {
    deletingIntentClientIdsRef.current.add(clientId);
  }, []);

  const { runAsync: onDeleteIndex, loading: isDeletingIndex } = useRequest(
    async (clientId: string) => {
      const currentIndex = findIndexByClientId(clientId);
      if (currentIndex < 0) {
        deletingIntentClientIdsRef.current.delete(clientId);
        setEditingIndexClientId((state) => (state === clientId ? undefined : state));
        return;
      }

      if (!dataId) {
        removeIndexes(currentIndex);
        deletingIntentClientIdsRef.current.delete(clientId);
        setEditingIndexClientId((state) => (state === clientId ? undefined : state));
        return;
      }

      const targetIndex = getValues().indexes[currentIndex];
      if (!targetIndex || !isDatasetDataEditableIndexType(targetIndex.type)) {
        deletingIntentClientIdsRef.current.delete(clientId);
        setEditingIndexClientId((state) => (state === clientId ? undefined : state));
        return;
      }
      const indexDataId = targetIndex.dataId;
      if (!indexDataId) {
        // Draft rows are not persisted, so deleting them is only a field-array operation.
        removeIndexes(currentIndex);
        deletingIntentClientIdsRef.current.delete(clientId);
        setEditingIndexClientId((state) => (state === clientId ? undefined : state));
        return;
      }

      if (pendingIndexClientIdsRef.current.has(clientId)) return;
      pendingIndexClientIdsRef.current.add(clientId);
      setDeletingIndexClientId(clientId);
      try {
        await deleteDatasetDataIndex({
          dataId,
          indexDataId
        });
        toast({
          title: t('common:delete_success'),
          status: 'success'
        });

        delete savedIndexMapRef.current[clientId];

        const latestIndex = findIndexByClientId(clientId);
        if (latestIndex < 0) return;

        const nextIndexes = (getValues().indexes || []).filter(
          (item) => item.clientId !== clientId
        );
        removeIndexes(latestIndex);

        const successData = getSuccessData(nextIndexes);
        if (successData) {
          onSuccess(successData);
        }
      } finally {
        setDeletingIndexClientId((state) => (state === clientId ? undefined : state));
        setEditingIndexClientId((state) => (state === clientId ? undefined : state));
        pendingIndexClientIdsRef.current.delete(clientId);
        deletingIntentClientIdsRef.current.delete(clientId);
      }
    },
    {
      refreshDeps: [dataId, findIndexByClientId, getSuccessData, getValues, removeIndexes, t, toast]
    }
  );

  useEffect(() => {
    deleteIndexRunnerRef.current = onDeleteIndex;
  }, [onDeleteIndex]);

  const maxToken = vectorModel?.config.maxToken ?? 2000;

  const submitData = handleSubmit((data) => {
    if (blockMissingIndexModel()) return;
    return dataId ? onUpdateData(data) : sureImportData(data);
  });
  const showTabs =
    !isMediaCollectionType(collection.type) &&
    (currentTab === TabEnum.chunk || currentTab === TabEnum.qa);

  return {
    collection,
    currentTab,
    mediaMeta,
    deletingIndexClientId,
    savingIndexClientIds,
    editingIndexClientId,
    focusIndexClientId,
    imagePreivewUrl,
    indexes,
    initLoading,
    isDeletingIndex,
    isSavingIndex: savingIndexClientIds.length > 0,
    isImporting,
    isUpdating,
    maxToken,
    register,
    showTabs,
    submitData,
    watchedIndexes,
    onDeleteIndex,
    onSaveIndex,
    onAddIndex,
    setCurrentTab,
    clearFocusIndexClientId,
    markEditingIndex,
    clearEditingIndex,
    markDeletingIndex,
    updateIndexFold
  };
};
