import { serviceSideProps } from '@/web/common/i18n/utils';
import AdminContainer from '@/pageComponents/admin/AdminContainer';
import BackgroundTasksOpsPage from '@/pageComponents/admin/ops/background-tasks';

const AdminOpsBackgroundTasksPage = () => {
  return (
    <AdminContainer>
      <BackgroundTasksOpsPage />
    </AdminContainer>
  );
};

export async function getServerSideProps(content: any) {
  return {
    props: {
      ...(await serviceSideProps({ content, ns: ['admin'] }))
    }
  };
}

export default AdminOpsBackgroundTasksPage;
