import dynamic from 'next/dynamic';

const OAuthDevicePage = dynamic(() => import('@/pageComponents/oauth/OAuthDevicePage'), {
  ssr: false
});

export default OAuthDevicePage;
