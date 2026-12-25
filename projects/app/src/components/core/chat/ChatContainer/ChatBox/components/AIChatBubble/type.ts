import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import type { MediaCitationQuoteItem } from '@fastgpt/global/core/dataset/mediaCitation';
import type { OnOpenCiteModalProps } from '@/web/core/chat/context/chatItemContext';

export type AIChatBubbleContentProps = {
  dataId: string;
  chatValue: AIChatItemValueItemType[];
  responseData?: ChatHistoryItemResType[];
  isLastChild: boolean;
  isChatting: boolean;
  allowedCitationIds?: Set<string>;
  mediaQuoteMap?: ReadonlyMap<string, MediaCitationQuoteItem>;
  onOpenCiteModal: (e?: OnOpenCiteModalProps) => void;
};

export type IndexedAIChatValue = {
  value: AIChatItemValueItemType;
  index: number;
};
