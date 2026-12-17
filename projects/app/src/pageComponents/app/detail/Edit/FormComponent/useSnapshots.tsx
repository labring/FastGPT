import { useMemoizedFn } from 'ahooks';
import { useRef, useState } from 'react';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { isEqual } from 'lodash-es';

export type SimpleAppSnapshotType = {
  title: string;
  isSaved?: boolean;
  appForm: AppFormEditFormType;
  sourceVersionId?: string;

  // abandon
  state?: AppFormEditFormType;
  diff?: Record<string, any>;
};
export type onSaveSnapshotFnType = (props: {
  appForm: AppFormEditFormType; // Current edited app form data
  title?: string;
  isSaved?: boolean;
  sourceVersionId?: string | null;
}) => Promise<boolean>;

export const compareSimpleAppSnapshot = (
  appForm1?: AppFormEditFormType,
  appForm2?: AppFormEditFormType
) => {
  if (
    appForm1?.chatConfig &&
    appForm2?.chatConfig &&
    !isEqual(
      {
        welcomeText: appForm1.chatConfig?.welcomeText || '',
        welcomeConfig: appForm1.chatConfig?.welcomeConfig || undefined,
        variables: appForm1.chatConfig?.variables || [],
        questionGuide: appForm1.chatConfig?.questionGuide || undefined,
        ttsConfig: appForm1.chatConfig?.ttsConfig || undefined,
        whisperConfig: appForm1.chatConfig?.whisperConfig || undefined,
        chatInputGuide: appForm1.chatConfig?.chatInputGuide || undefined,
        fileSelectConfig: appForm1.chatConfig?.fileSelectConfig || undefined
      },
      {
        welcomeText: appForm2.chatConfig?.welcomeText || '',
        welcomeConfig: appForm2.chatConfig?.welcomeConfig || undefined,
        variables: appForm2.chatConfig?.variables || [],
        questionGuide: appForm2.chatConfig?.questionGuide || undefined,
        ttsConfig: appForm2.chatConfig?.ttsConfig || undefined,
        whisperConfig: appForm2.chatConfig?.whisperConfig || undefined,
        chatInputGuide: appForm2.chatConfig?.chatInputGuide || undefined,
        fileSelectConfig: appForm2.chatConfig?.fileSelectConfig || undefined
      }
    )
  ) {
    console.log('chatConfig not equal');
    return false;
  }

  return isEqual({ ...appForm1, chatConfig: undefined }, { ...appForm2, chatConfig: undefined });
};

export const useSimpleAppSnapshots = (appId: string) => {
  const forbiddenSaveSnapshot = useRef(false);
  const activeSourceVersionIdRef = useRef<string | undefined>(undefined);
  const [past, setPast] = useState<SimpleAppSnapshotType[]>([]);

  const saveSnapshot: onSaveSnapshotFnType = useMemoizedFn(
    async ({ appForm, title, isSaved, sourceVersionId }) => {
      if (forbiddenSaveSnapshot.current) {
        forbiddenSaveSnapshot.current = false;
        return false;
      }

      if (sourceVersionId !== undefined) {
        activeSourceVersionIdRef.current = sourceVersionId || undefined;
      }
      const resolvedSourceVersionId =
        sourceVersionId === undefined
          ? activeSourceVersionIdRef.current
          : sourceVersionId || undefined;

      if (past.length === 0) {
        setPast([
          {
            title: title || formatTime2YMDHMS(new Date()),
            isSaved,
            appForm,
            ...(resolvedSourceVersionId ? { sourceVersionId: resolvedSourceVersionId } : {})
          }
        ]);
        return true;
      }

      const pastState = past[0];
      const isPastEqual = compareSimpleAppSnapshot(pastState?.appForm, appForm);
      if (isPastEqual) {
        if (
          sourceVersionId !== undefined &&
          pastState?.sourceVersionId !== resolvedSourceVersionId
        ) {
          setPast((prev) =>
            prev.map((entry, index) =>
              index === 0 ? { ...entry, sourceVersionId: resolvedSourceVersionId } : entry
            )
          );
        }
        return false;
      }

      setPast((prev) => [
        {
          appForm,
          title: title || formatTime2YMDHMS(new Date()),
          isSaved,
          ...(resolvedSourceVersionId ? { sourceVersionId: resolvedSourceVersionId } : {})
        },
        ...prev.slice(0, 99)
      ]);

      return true;
    }
  );

  /** 保存成功后仅结束当前工作副本对来源版本的继承，保留历史快照自身记录的 sourceVersionId。 */
  const clearSourceVersionId = useMemoizedFn((targetSourceVersionId?: string) => {
    if (!targetSourceVersionId) return;
    if (activeSourceVersionIdRef.current === targetSourceVersionId) {
      activeSourceVersionIdRef.current = undefined;
    }
  });

  return { forbiddenSaveSnapshot, past, setPast, saveSnapshot, clearSourceVersionId };
};

export default function Snapshots() {
  return <></>;
}
