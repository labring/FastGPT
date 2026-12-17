import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRunnerIdentifiers,
  buildRunnerManifests,
  hasSufficientQuota,
  inspectPodReadiness,
  parseK8sQuantity
} from './sealos-runner.mjs';

test('parseK8sQuantity parses CPU and byte units accurately', () => {
  assert.equal(parseK8sQuantity('4', 'cpu'), 4000);
  assert.equal(parseK8sQuantity('500m', 'cpu'), 500);
  assert.equal(parseK8sQuantity('12Gi', 'bytes'), 12 * 1024 ** 3);
  assert.equal(parseK8sQuantity('512Mi', 'bytes'), 512 * 1024 ** 2);
  assert.equal(parseK8sQuantity('20G', 'bytes'), 20 * 1e9);
  assert.equal(parseK8sQuantity('', 'bytes'), null);
});

test('hasSufficientQuota detects available capacity and quota exhaustion', () => {
  const availableQuota = {
    items: [
      {
        metadata: { name: 'quota-ns-jhwsbwv9' },
        status: {
          hard: {
            pods: '20',
            'limits.cpu': '16',
            'limits.memory': '64Gi',
            'limits.ephemeral-storage': '100Gi'
          },
          used: {
            pods: '3',
            'limits.cpu': '12',
            'limits.memory': '36Gi',
            'limits.ephemeral-storage': '60Gi'
          }
        }
      }
    ]
  };
  assert.equal(hasSufficientQuota(availableQuota).ok, true);

  const cpuFullQuota = {
    items: [
      {
        metadata: { name: 'quota-ns-jhwsbwv9' },
        status: {
          hard: {
            pods: '20',
            'limits.cpu': '16',
            'limits.memory': '64Gi',
            'limits.ephemeral-storage': '100Gi'
          },
          used: {
            pods: '4',
            'limits.cpu': '14',
            'limits.memory': '48Gi',
            'limits.ephemeral-storage': '80Gi'
          }
        }
      }
    ]
  };
  const result = hasSufficientQuota(cpuFullQuota);
  assert.equal(result.ok, false);
  assert.match(result.reason, /limits\.cpu/);
});

test('inspectPodReadiness distinguishes running, pending, and fatal states', () => {
  assert.equal(inspectPodReadiness({ items: [] }).state, 'pending');
  assert.equal(inspectPodReadiness({ items: [{ status: { phase: 'Running' } }] }).state, 'running');

  const imageError = {
    items: [
      {
        status: {
          phase: 'Pending',
          containerStatuses: [
            {
              state: {
                waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image' }
              }
            }
          ]
        }
      }
    ]
  };
  assert.equal(inspectPodReadiness(imageError).state, 'failed');

  const schedBlocked = {
    items: [
      {
        status: {
          phase: 'Pending',
          conditions: [
            {
              type: 'PodScheduled',
              status: 'False',
              reason: 'Unschedulable',
              message: '0/5 nodes are available: Insufficient memory'
            }
          ]
        }
      }
    ]
  };
  assert.equal(inspectPodReadiness(schedBlocked).state, 'failed');
});

test('buildRunnerManifests sets non-privileged pod, disabled SA token, and explicit limits', () => {
  const ids = buildRunnerIdentifiers('123456', '2');
  assert.equal(ids.jobName, 'gh-runner-pro-123456-2');

  const { secret, job } = buildRunnerManifests({
    namespace: 'ns-jhwsbwv9',
    jobName: ids.jobName,
    secretName: ids.secretName,
    jitConfig: 'encoded-secret',
    runId: '123456',
    repository: 'labring/FastGPT'
  });

  assert.equal(secret.stringData.jitconfig, 'encoded-secret');
  const podSpec = job.spec.template.spec;
  assert.equal(podSpec.automountServiceAccountToken, false);
  assert.equal(podSpec.restartPolicy, 'Never');
  assert.equal(job.spec.backoffLimit, 0);
  assert.equal(podSpec.containers[0].resources.limits.cpu, '4');
  assert.equal(podSpec.containers[0].resources.limits.memory, '12Gi');
  assert.equal(podSpec.containers[0].securityContext, undefined);
});
