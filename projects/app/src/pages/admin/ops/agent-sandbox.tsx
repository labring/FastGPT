import { serviceSideProps } from '@/web/common/i18n/utils';
import AdminContainer from '@/pageComponents/admin/AdminContainer';
import AgentSandboxOpsPage from '@/pageComponents/admin/ops/agent-sandbox';

const AdminOpsAgentSandboxPage = () => {
  return (
    <AdminContainer>
      <AgentSandboxOpsPage />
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

export default AdminOpsAgentSandboxPage;
