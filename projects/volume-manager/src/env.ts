import { z } from 'zod';
import { NumSchema } from '@fastgpt/global/common/zod';

const schema = z.object({
  PORT: NumSchema.default(3000),
  VM_AUTH_TOKEN: z.string().min(1),
  VM_RUNTIME: z.enum(['docker', 'kubernetes']).default('kubernetes'),
  VM_DOCKER_SOCKET: z.string().default('/var/run/docker.sock'),
  VM_DOCKER_API_VERSION: z.string().default('v1.44'),
  VM_K8S_NAMESPACE: z.string().default('opensandbox'),
  VM_K8S_PVC_STORAGE_CLASS: z.string().default('')
});

const result = schema.safeParse(process.env);

if (!result.success) {
  const missing = result.error.issues.map((i) => i.path.join('.')).join(', ');
  console.error(`[volume-manager] Invalid environment variables: ${missing}`);
  process.exit(1);
}

export const env = result.data;
