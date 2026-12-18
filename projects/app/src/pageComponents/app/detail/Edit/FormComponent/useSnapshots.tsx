import { useMemoizedFn } from 'ahooks';
import { useRef, useState } from 'react';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { isEqual } from 'lodash-es';

export type SimpleAppSnapshotType = {
  title: string;
  isSaved?: boolean;
  appForm: AppFormEditFormType;
  /** 该表单快照对应的云端来源版本 ID；缺省（undefined）表示无明确来源，由服务端歧义保护兜底。 */
  sourceVersionId?: string;

  // abandon
  state?: AppFormEditFormType;
  diff?: Record<string, any>;
};
export type onSaveSnapshotFnType = (props: {
  appForm: AppFormEditFormType; // Current edited app form data
  title?: string;
  isSaved?: boolean;
  sourceVersionId?: string;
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

export const useSimpleAppSnapshots = (_appId: string, currentSourceVersionId?: string) => {
  const forbiddenSaveSnapshot = useRef(false);
  const [past, setPast] = useState<SimpleAppSnapshotType[]>([]);

  const saveSnapshot: onSaveSnapshotFnType = useMemoizedFn(async (props) => {
    const { appForm, title, isSaved } = props;
    if (forbiddenSaveSnapshot.current) {
      forbiddenSaveSnapshot.current = false;
      return false;
    }

    const hasExplicitSourceVersionId = Object.hasOwn(props, 'sourceVersionId');
    const nextSourceVersionId = hasExplicitSourceVersionId
      ? props.sourceVersionId
      : currentSourceVersionId;

    if (past.length === 0) {
      setPast([
        {
          title: title || formatTime2YMDHMS(new Date()),
          isSaved,
          appForm,
          ...(nextSourceVersionId !== undefined ? { sourceVersionId: nextSourceVersionId } : {})
        }
      ]);
      return true;
    }

    const pastState = past[0];
    const isPastEqual =
      compareSimpleAppSnapshot(pastState?.appForm, appForm) &&
      pastState?.sourceVersionId === nextSourceVersionId;
    if (isPastEqual) return false;

    setPast((past) => [
      {
        appForm,
        title: title || formatTime2YMDHMS(new Date()),
        isSaved,
        ...(nextSourceVersionId !== undefined ? { sourceVersionId: nextSourceVersionId } : {})
      },
      ...past.slice(0, 99)
    ]);

    return true;
  });

  return { forbiddenSaveSnapshot, past, setPast, saveSnapshot };
};

export default function Snapshots() {
  return <></>;
}
