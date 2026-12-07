import type { TextNode } from 'lexical';
import { mergeRegister } from '@lexical/utils';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { useCallback, useEffect, useMemo } from 'react';
import { getHashtagRegexString } from './utils';
import { registerLexicalTextEntity } from '../../utils';
import type { EditorVariablePickerType } from '@fastgpt/global/core/workflow/type/io';
import { $createVariableNode, VariableNode } from './node';
import { useSafeTranslation } from '../../../../../../hooks/useSafeTranslation';

const REGEX = new RegExp(getHashtagRegexString(), 'i');

export default function VariablePlugin({ variables }: { variables: EditorVariablePickerType[] }) {
  const [editor] = useLexicalComposerContext();
  const { t: translate }: { t: (key: string) => string } = useSafeTranslation();
  useEffect(() => {
    if (!editor.hasNodes([VariableNode]))
      throw new Error('VariablePlugin: VariableNode not registered on editor');
  }, [editor]);

  const variableKeys: Array<string> = useMemo(() => {
    return variables.map((item) => item.key);
  }, [variables]);

  const createVariableNode = useCallback(
    (textNode: TextNode): VariableNode => {
      const currentVariable = variables.find(
        (item) => item.key === textNode.getTextContent().replace(/[{}]/g, '')
      );
      const variableLabel = currentVariable?.label ? translate(currentVariable.label) : undefined;
      return $createVariableNode(textNode.getTextContent(), variableLabel || '');
    },
    [translate, variables]
  );

  const getVariableMatch = useCallback(
    (text: string) => {
      const matches = REGEX.exec(text);
      if (!matches) return null;
      if (variableKeys.indexOf(matches[3]) === -1) return null;
      const hashtagLength = matches[3].length + 4;
      const startOffset = matches.index;
      const endOffset = startOffset + hashtagLength;
      return {
        end: endOffset,
        start: startOffset
      };
    },
    [variableKeys]
  );

  useEffect(() => {
    return mergeRegister(
      ...registerLexicalTextEntity({
        editor,
        getMatch: getVariableMatch,
        targetNode: VariableNode,
        createNode: createVariableNode
      })
    );
  }, [createVariableNode, editor, getVariableMatch]);

  return null;
}
