import dynamic from 'next/dynamic';

const OAuthAuthorizePage = dynamic(() => import('@/pageComponents/oauth/OAuthAuthorizePage'), {
  ssr: false
});

export default OAuthAuthorizePage;
