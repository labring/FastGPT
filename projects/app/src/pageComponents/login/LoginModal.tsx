import React from 'react';
import { LoginContainer } from '@/pageComponents/login';
import { type LoginSuccessResponseType } from '@fastgpt/global/openapi/support/user/account/login/api';
import AuthPageShell from './AuthPageShell';

type LoginModalProps = {
  onSuccess: (e: LoginSuccessResponseType) => any;
};

const LoginModal = ({ onSuccess }: LoginModalProps) => {
  return (
    <AuthPageShell
      outerProps={{ userSelect: 'none', px: 0, pt: 0, pb: 0 }}
      containerProps={{ h: '100vh' }}
      cardProps={{
        w: ['100%', '560px'],
        h: ['100%', 'auto'],
        minH: ['100%', '520px'],
        px: ['8', '90px'],
        py: ['38px', '90px']
      }}
    >
      <LoginContainer onSuccess={onSuccess} />
    </AuthPageShell>
  );
};

export default LoginModal;
