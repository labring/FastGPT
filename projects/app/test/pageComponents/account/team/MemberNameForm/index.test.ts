import type { ReactElement, ReactNode } from 'react';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  updateName: vi.fn(),
  initUserInfo: vi.fn(),
  markInteracted: vi.fn(),
  loading: false,
  nameError: '',
  requestOptions: undefined as undefined | { onError?: (error: unknown) => void }
}));

vi.mock('@chakra-ui/react', () => ({
  Box: 'box',
  Button: 'button',
  FormControl: 'form-control',
  FormErrorMessage: 'form-error',
  Input: 'input'
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({ default: 'modal' }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (_service: unknown, options?: { onError?: (error: unknown) => void }) => {
    mocks.requestOptions = options;
    return { run: mocks.updateName, loading: mocks.loading };
  }
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ initUserInfo: mocks.initUserInfo })
}));
vi.mock('@/web/support/user/team/api', () => ({ putUpdateMemberName: vi.fn() }));
vi.mock('@/pageComponents/account/team/MemberNameForm/useMemberNameForm', () => ({
  useMemberNameForm: () => ({
    memberName: '张三',
    nameError: mocks.nameError,
    showNameError: !!mocks.nameError,
    markInteracted: mocks.markInteracted,
    onNameChange: vi.fn(),
    parseMemberName: () => '张三'
  })
}));

vi.stubGlobal('React', await import('react'));
const MemberNameForm = (await import('@/pageComponents/account/team/MemberNameForm')).default;
const ForceMemberNameModal = (await import('@/components/Layout/ForceMemberNameModal')).default;
const MemberNameModal = (await import('@/pageComponents/account/info/MemberNameModal')).default;

const findInput = (node: ReactNode): ReactElement => {
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (element?.type === 'input') return element;

  const children = Array.isArray(element?.props?.children)
    ? element.props.children
    : [element?.props?.children];
  for (const child of children) {
    if (!child) continue;
    try {
      return findInput(child);
    } catch {}
  }
  throw new Error('Unable to find member name input');
};

describe.each([true, false])('MemberNameForm dismissible=%s Enter submission', (dismissible) => {
  const getKeyDownHandler = () =>
    findInput(MemberNameForm({ defaultName: '张三', dismissible, onSubmitted: vi.fn() })).props
      .onKeyDown;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loading = false;
    mocks.nameError = '';
  });

  it.each([
    ['IME composition', { key: 'Enter', keyCode: 13, isComposing: true }],
    ['IME fallback key code', { key: 'Enter', keyCode: 229, isComposing: false }],
    ['another key', { key: 'a', keyCode: 65, isComposing: false }]
  ])('preserves default input behavior without submitting for %s', (_case, event) => {
    const preventDefault = vi.fn();
    getKeyDownHandler()({
      key: event.key,
      keyCode: event.keyCode,
      nativeEvent: { isComposing: event.isComposing },
      preventDefault
    });

    expect(mocks.updateName).not.toHaveBeenCalled();
    expect(mocks.markInteracted).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('submits once when Enter is pressed again after confirming the IME candidate', () => {
    const onKeyDown = getKeyDownHandler();
    const preventDefault = vi.fn();
    onKeyDown({
      key: 'Enter',
      keyCode: 229,
      nativeEvent: { isComposing: true },
      preventDefault
    });
    onKeyDown({
      key: 'Enter',
      keyCode: 13,
      nativeEvent: { isComposing: false },
      preventDefault
    });

    expect(mocks.updateName).toHaveBeenCalledTimes(1);
    expect(mocks.markInteracted).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it.each(['loading', 'invalid name'])('does not submit with %s', (state) => {
    mocks.loading = state === 'loading';
    mocks.nameError = state === 'invalid name' ? 'Name required' : '';
    getKeyDownHandler()({
      key: 'Enter',
      keyCode: 13,
      nativeEvent: { isComposing: false },
      preventDefault: vi.fn()
    });
    expect(mocks.updateName).not.toHaveBeenCalled();
  });
});

describe('MemberNameForm 403 recovery via real modal entrypoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loading = false;
    mocks.nameError = '';
    mocks.requestOptions = undefined;
  });

  it('recovers ForceMemberNameModal on 403 only when refreshed isSetMemberName is true, and never recovers MemberNameModal', async () => {
    const onSuccess = vi.fn();
    const forceEl = ForceMemberNameModal({ onSuccess }) as ReactElement<
      Parameters<typeof MemberNameForm>[0]
    >;
    const onSubmitted = vi.fn(forceEl.props.onSubmitted);
    MemberNameForm({ ...forceEl.props, onSubmitted });

    // 1. 回读确认 isSetMemberName === true：解锁并回调 onSuccess
    mocks.initUserInfo.mockResolvedValueOnce({ team: { isSetMemberName: true } });
    mocks.requestOptions?.onError?.({ statusText: TeamErrEnum.memberNameEditDisabled });
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));

    // 2. 回读仍为 false、返回 null 或抛错：均不得调用 onSubmitted / onSuccess
    for (const next of [
      () => mocks.initUserInfo.mockResolvedValueOnce({ team: { isSetMemberName: false } }),
      () => mocks.initUserInfo.mockResolvedValueOnce(null),
      () => mocks.initUserInfo.mockRejectedValueOnce(new Error('network'))
    ]) {
      onSuccess.mockClear();
      onSubmitted.mockClear();
      const prevCalls = mocks.initUserInfo.mock.calls.length;
      next();
      mocks.requestOptions?.onError?.({ statusText: TeamErrEnum.memberNameEditDisabled });
      await vi.waitFor(() => expect(mocks.initUserInfo).toHaveBeenCalledTimes(prevCalls + 1));
      await Promise.resolve();
      expect(onSubmitted).not.toHaveBeenCalled();
      expect(onSuccess).not.toHaveBeenCalled();
    }

    // 3. 个人页 MemberNameModal 遇到 403：不触发回读，不误调 onClose / onSuccess
    mocks.initUserInfo.mockClear();
    mocks.initUserInfo.mockResolvedValueOnce({ team: { isSetMemberName: true } });
    const onClose = vi.fn();
    const onProfileSuccess = vi.fn();
    const profileEl = MemberNameModal({
      memberName: '张三',
      onClose,
      onSuccess: onProfileSuccess
    }) as ReactElement<Parameters<typeof MemberNameForm>[0]>;
    expect(profileEl.type).toBe(MemberNameForm);
    expect(forceEl.type).toBe(MemberNameForm);
    MemberNameForm(profileEl.props);
    mocks.requestOptions?.onError?.({ statusText: TeamErrEnum.memberNameEditDisabled });
    expect(mocks.initUserInfo).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onProfileSuccess).not.toHaveBeenCalled();
  });
});
