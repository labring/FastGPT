import { serviceSideProps } from '@/web/common/i18n/utils';
import ExternalDatasetProvider from '@/pageComponents/admin/config/ExternalDatasetProvider';

export async function getServerSideProps(content: any) {
  return {
    props: {
      ...(await serviceSideProps({ content, ns: ['admin', 'app', 'marketplace'] }))
    }
  };
}

export default ExternalDatasetProvider;
