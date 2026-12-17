import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_RUNNER_IMAGE = 'ghcr.io/actions/actions-runner:latest';
export const DEFAULT_REQUIRED_RESOURCES = Object.freeze({
  pods: 1,
  cpuMillis: 4000,
  memoryBytes: 12 * 1024 ** 3,
  ephemeralStorageBytes: 20 * 1024 ** 3
});

const BINARY_SUFFIX_MULTIPLIERS = {
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5
};

const DECIMAL_SUFFIX_MULTIPLIERS = {
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15
};

const FATAL_POD_WAITING_REASONS = new Set([
  'ImagePullBackOff',
  'ErrImagePull',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CreateContainerError'
]);

/**
 * Parse a Kubernetes resource quantity string (CPU or byte quantity) into a base numeric unit:
 * - CPU quantities return millicores (e.g. "4" -> 4000, "500m" -> 500)
 * - Memory/storage quantities return bytes (e.g. "12Gi" -> 12 * 1024^3)
 */
export function parseK8sQuantity(rawValue, kind = 'bytes') {
  if (rawValue === undefined || rawValue === null) return null;
  const value = String(rawValue).trim();
  if (!value) return null;

  if (kind === 'cpu') {
    if (value.endsWith('m')) {
      const num = Number(value.slice(0, -1));
      return Number.isFinite(num) ? num : null;
    }
    const num = Number(value);
    return Number.isFinite(num) ? num * 1000 : null;
  }

  const match = value.match(/^([0-9]+(?:\.[0-9]+)?)(Ki|Mi|Gi|Ti|Pi|k|M|G|T|P)?$/);
  if (!match) return null;
  const num = Number(match[1]);
  const suffix = match[2] ?? '';
  if (!suffix) return num;
  const multiplier = BINARY_SUFFIX_MULTIPLIERS[suffix] ?? DECIMAL_SUFFIX_MULTIPLIERS[suffix];
  return multiplier ? num * multiplier : null;
}

/**
 * Check whether every ResourceQuota in the namespace has enough headroom for one runner Pod.
 */
export function hasSufficientQuota(resourceQuotaList, required = DEFAULT_REQUIRED_RESOURCES) {
  const items = resourceQuotaList?.items ?? [];
  for (const quota of items) {
    const hard = quota?.status?.hard ?? {};
    const used = quota?.status?.used ?? {};

    const checks = [
      { key: 'pods', kind: 'raw', need: required.pods },
      { key: 'limits.cpu', kind: 'cpu', need: required.cpuMillis },
      { key: 'limits.memory', kind: 'bytes', need: required.memoryBytes },
      { key: 'limits.ephemeral-storage', kind: 'bytes', need: required.ephemeralStorageBytes }
    ];

    for (const { key, kind, need } of checks) {
      if (!(key in hard)) continue;
      const hardVal = kind === 'raw' ? Number(hard[key]) : parseK8sQuantity(hard[key], kind);
      const usedVal =
        key in used ? (kind === 'raw' ? Number(used[key]) : parseK8sQuantity(used[key], kind)) : 0;
      if (!Number.isFinite(hardVal) || !Number.isFinite(usedVal)) continue;
      if (hardVal - usedVal < need) {
        return {
          ok: false,
          reason: `quota "${quota?.metadata?.name ?? 'unknown'}" exhausted for ${key} (hard=${hard[key]}, used=${used[key] ?? '0'})`
        };
      }
    }
  }
  return { ok: true, reason: '' };
}

/**
 * Inspect a Kubernetes Pod status to detect fatal scheduling or image pull errors early.
 */
export function inspectPodReadiness(podList) {
  const pod = podList?.items?.[0];
  if (!pod) return { state: 'pending', reason: 'pod not created yet' };

  const phase = pod?.status?.phase ?? '';
  if (phase === 'Failed') {
    return {
      state: 'failed',
      reason: pod?.status?.reason || pod?.status?.message || 'pod phase Failed'
    };
  }

  for (const cond of pod?.status?.conditions ?? []) {
    if (cond?.type === 'PodScheduled' && cond?.status === 'False') {
      const msg = `${cond?.reason ?? ''} ${cond?.message ?? ''}`;
      if (/Insufficient|exceeded quota|Unschedulable/i.test(msg)) {
        return { state: 'failed', reason: `scheduling blocked: ${msg.trim()}` };
      }
    }
  }

  for (const cs of [
    ...(pod?.status?.initContainerStatuses ?? []),
    ...(pod?.status?.containerStatuses ?? [])
  ]) {
    const waitingReason = cs?.state?.waiting?.reason;
    if (waitingReason && FATAL_POD_WAITING_REASONS.has(waitingReason)) {
      return {
        state: 'failed',
        reason: `${waitingReason}: ${cs?.state?.waiting?.message ?? ''}`.trim()
      };
    }
    if (cs?.state?.terminated?.reason && phase !== 'Succeeded') {
      return { state: 'failed', reason: `terminated: ${cs.state.terminated.reason}` };
    }
  }

  if (phase === 'Running') {
    return { state: 'running', reason: '' };
  }
  return { state: 'pending', reason: phase || 'Pending' };
}

/**
 * Build deterministic Kubernetes resource names and labels for a workflow run attempt.
 */
export function buildRunnerIdentifiers(runId, runAttempt = '1') {
  const cleanRunId = String(runId).replace(/[^a-zA-Z0-9-]/g, '');
  const cleanAttempt = String(runAttempt).replace(/[^a-zA-Z0-9-]/g, '') || '1';
  const suffix = `${cleanRunId}-${cleanAttempt}`;
  return {
    runnerName: `sealos-pro-${suffix}`,
    label: `sealos-pro-${suffix}`,
    jobName: `gh-runner-pro-${suffix}`,
    secretName: `jit-gh-runner-pro-${suffix}`
  };
}

/**
 * Build the ephemeral Kubernetes Secret and batch/v1 Job manifests for a JIT GitHub runner.
 */
export function buildRunnerManifests({
  namespace,
  jobName,
  secretName,
  jitConfig,
  image = DEFAULT_RUNNER_IMAGE,
  runId = '',
  repository = ''
}) {
  const commonLabels = {
    'app.kubernetes.io/name': 'github-actions-runner',
    'app.kubernetes.io/part-of': 'fastgpt-pro-ci',
    'fastgpt.io/run-id': String(runId)
  };

  const secret = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: secretName,
      namespace,
      labels: commonLabels
    },
    type: 'Opaque',
    stringData: {
      jitconfig: jitConfig
    }
  };

  const job = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: jobName,
      namespace,
      labels: commonLabels,
      annotations: {
        'fastgpt.io/repository': String(repository)
      }
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: 5400,
      ttlSecondsAfterFinished: 180,
      template: {
        metadata: {
          labels: {
            ...commonLabels,
            'job-name': jobName
          }
        },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          containers: [
            {
              name: 'runner',
              image,
              imagePullPolicy: 'IfNotPresent',
              command: ['bash', '-lc', 'exec /home/runner/run.sh --jitconfig "$JIT_CONFIG"'],
              env: [
                {
                  name: 'JIT_CONFIG',
                  valueFrom: {
                    secretKeyRef: {
                      name: secretName,
                      key: 'jitconfig'
                    }
                  }
                }
              ],
              resources: {
                requests: {
                  cpu: '2',
                  memory: '6Gi',
                  'ephemeral-storage': '10Gi'
                },
                limits: {
                  cpu: '4',
                  memory: '12Gi',
                  'ephemeral-storage': '20Gi'
                }
              }
            }
          ]
        }
      }
    }
  };

  return { secret, job };
}

function writeGithubOutput(outputs) {
  const outputPath = process.env.GITHUB_OUTPUT;
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  if (outputPath) {
    writeFileSync(outputPath, `${lines.join('\n')}\n`, { flag: 'a' });
  } else {
    console.log(lines.join('\n'));
  }
}

function appendStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    writeFileSync(summaryPath, `${markdown}\n`, { flag: 'a' });
  }
}

function runKubectl(kubeconfigPath, args, { input } = {}) {
  return execFileSync('kubectl', ['--kubeconfig', kubeconfigPath, ...args], {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

function resolveNamespace(kubeconfigPath) {
  try {
    const ns = runKubectl(kubeconfigPath, [
      'config',
      'view',
      '--minify',
      '-o',
      'jsonpath={.contexts[0].context.namespace}'
    ]).trim();
    return ns || 'ns-jhwsbwv9';
  } catch {
    return 'ns-jhwsbwv9';
  }
}

async function githubRequest(url, token, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json, text };
}

function cleanupK8sResources(kubeconfigPath, namespace, jobName, secretName) {
  try {
    runKubectl(kubeconfigPath, [
      'delete',
      'job',
      jobName,
      '-n',
      namespace,
      '--ignore-not-found',
      '--wait=false'
    ]);
  } catch (err) {
    console.warn(`Warning: failed to delete job ${jobName}: ${err.message}`);
  }
  try {
    runKubectl(kubeconfigPath, [
      'delete',
      'secret',
      secretName,
      '-n',
      namespace,
      '--ignore-not-found',
      '--wait=false'
    ]);
  } catch (err) {
    console.warn(`Warning: failed to delete secret ${secretName}: ${err.message}`);
  }
}

async function deleteGithubRunnerByName(repository, token, runnerName) {
  try {
    const listRes = await githubRequest(
      `https://api.github.com/repos/${repository}/actions/runners?name=${encodeURIComponent(runnerName)}`,
      token
    );
    const runner = listRes.json?.runners?.find((r) => r.name === runnerName);
    if (runner?.id) {
      await githubRequest(
        `https://api.github.com/repos/${repository}/actions/runners/${runner.id}`,
        token,
        { method: 'DELETE' }
      );
    }
  } catch (err) {
    console.warn(`Warning: failed to clean up GitHub runner ${runnerName}: ${err.message}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeTempKubeconfig(kubeconfigContent) {
  const baseDir = process.env.RUNNER_TEMP || '/tmp';
  mkdirSync(baseDir, { recursive: true });
  const kcPath = path.join(baseDir, `sealos-kc-${process.pid}.yaml`);
  writeFileSync(kcPath, kubeconfigContent, { mode: 0o600 });
  chmodSync(kcPath, 0o600);
  return kcPath;
}

export async function prepareRunner() {
  const kubeconfig = (process.env.SEALOS_KUBECONFIG || '').trim();
  const jitToken = (process.env.RUNNER_JIT_TOKEN || '').trim();
  const repository = process.env.GITHUB_REPOSITORY || '';
  const runId = process.env.GITHUB_RUN_ID || 'local';
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT || '1';
  const timeoutSec = Number(process.env.SEALOS_READY_TIMEOUT_SEC || 120);
  const ids = buildRunnerIdentifiers(runId, runAttempt);

  const fallback = (reason) => {
    console.log(`[sealos-runner] Fallback to ubuntu-latest: ${reason}`);
    appendStepSummary(`> Runner: **GitHub \`ubuntu-latest\`** (Sealos fallback: ${reason})`);
    writeGithubOutput({
      use_sealos: 'false',
      runner_json: JSON.stringify('ubuntu-latest'),
      job_name: '',
      secret_name: '',
      namespace: ''
    });
  };

  if (!kubeconfig || !jitToken) {
    return fallback('SEALOS_KUBECONFIG or RUNNER_JIT_TOKEN secret is not configured');
  }

  let kcPath;
  try {
    execFileSync('kubectl', ['version', '--client'], { stdio: 'ignore' });
  } catch {
    return fallback('kubectl CLI is unavailable on prepare-runner host');
  }

  try {
    kcPath = writeTempKubeconfig(kubeconfig);
    const namespace = resolveNamespace(kcPath);

    try {
      runKubectl(kcPath, ['get', 'namespace', namespace, '--request-timeout=10s']);
    } catch (err) {
      return fallback(`Sealos API unreachable (${err.message.split('\n')[0]})`);
    }

    try {
      const quotaJson = JSON.parse(
        runKubectl(kcPath, [
          'get',
          'resourcequota',
          '-n',
          namespace,
          '-o',
          'json',
          '--request-timeout=10s'
        ])
      );
      const quotaCheck = hasSufficientQuota(quotaJson);
      if (!quotaCheck.ok) {
        return fallback(quotaCheck.reason);
      }
    } catch (err) {
      console.warn(
        `[sealos-runner] Unable to query resourcequota, continuing cautiously: ${err.message}`
      );
    }

    const jitRes = await githubRequest(
      `https://api.github.com/repos/${repository}/actions/runners/generate-jitconfig`,
      jitToken,
      {
        method: 'POST',
        body: {
          name: ids.runnerName,
          runner_group_id: 1,
          labels: ['self-hosted', ids.label],
          work_folder: '_work'
        }
      }
    );

    const encodedJitConfig = jitRes.json?.encoded_jit_config;
    if (!jitRes.ok || !encodedJitConfig) {
      return fallback(`generate-jitconfig failed (status=${jitRes.status})`);
    }

    const { secret, job } = buildRunnerManifests({
      namespace,
      jobName: ids.jobName,
      secretName: ids.secretName,
      jitConfig: encodedJitConfig,
      runId,
      repository
    });

    try {
      runKubectl(kcPath, ['apply', '-f', '-'], { input: JSON.stringify(secret) });
      const createdJob = JSON.parse(
        runKubectl(kcPath, ['apply', '-f', '-', '-o', 'json'], { input: JSON.stringify(job) })
      );
      const jobUid = createdJob?.metadata?.uid;
      if (jobUid) {
        const ownerPatch = {
          metadata: {
            ownerReferences: [
              {
                apiVersion: 'batch/v1',
                kind: 'Job',
                name: ids.jobName,
                uid: jobUid,
                controller: true,
                blockOwnerDeletion: true
              }
            ]
          }
        };
        runKubectl(kcPath, [
          'patch',
          'secret',
          ids.secretName,
          '-n',
          namespace,
          '--type=merge',
          '-p',
          JSON.stringify(ownerPatch)
        ]);
      }
    } catch (err) {
      cleanupK8sResources(kcPath, namespace, ids.jobName, ids.secretName);
      await deleteGithubRunnerByName(repository, jitToken, ids.runnerName);
      return fallback(`failed to create Sealos runner job (${err.message.split('\n')[0]})`);
    }

    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      try {
        const podList = JSON.parse(
          runKubectl(kcPath, [
            'get',
            'pods',
            '-n',
            namespace,
            '-l',
            `job-name=${ids.jobName}`,
            '-o',
            'json',
            '--request-timeout=10s'
          ])
        );
        const podCheck = inspectPodReadiness(podList);
        if (podCheck.state === 'failed') {
          cleanupK8sResources(kcPath, namespace, ids.jobName, ids.secretName);
          await deleteGithubRunnerByName(repository, jitToken, ids.runnerName);
          return fallback(`Sealos pod failed (${podCheck.reason})`);
        }
      } catch (err) {
        console.warn(`[sealos-runner] Pod poll warning: ${err.message}`);
      }

      const runnersRes = await githubRequest(
        `https://api.github.com/repos/${repository}/actions/runners?name=${encodeURIComponent(ids.runnerName)}`,
        jitToken
      );
      const runner = runnersRes.json?.runners?.find((r) => r.name === ids.runnerName);
      if (runner && runner.status === 'online') {
        console.log(`[sealos-runner] Sealos runner ${ids.runnerName} is online in ${namespace}.`);
        appendStepSummary(`> Runner: **Sealos Ephemeral Pod** (\`${namespace}/${ids.jobName}\`)`);
        writeGithubOutput({
          use_sealos: 'true',
          runner_json: JSON.stringify(['self-hosted', ids.label]),
          job_name: ids.jobName,
          secret_name: ids.secretName,
          namespace
        });
        return;
      }

      await sleep(4000);
    }

    cleanupK8sResources(kcPath, namespace, ids.jobName, ids.secretName);
    await deleteGithubRunnerByName(repository, jitToken, ids.runnerName);
    return fallback(`runner did not come online within ${timeoutSec}s`);
  } finally {
    if (kcPath) {
      rmSync(kcPath, { force: true });
    }
  }
}

export async function cleanupRunner() {
  const kubeconfig = (process.env.SEALOS_KUBECONFIG || '').trim();
  const jobName = (process.env.SEALOS_JOB_NAME || '').trim();
  const secretName = (process.env.SEALOS_SECRET_NAME || '').trim();
  const namespace = (process.env.SEALOS_NAMESPACE || '').trim() || 'ns-jhwsbwv9';
  if (!kubeconfig || !jobName) {
    console.log('[sealos-runner] Nothing to clean up.');
    return;
  }

  let kcPath;
  try {
    kcPath = writeTempKubeconfig(kubeconfig);
    cleanupK8sResources(kcPath, namespace, jobName, secretName || `jit-${jobName}`);
    console.log(`[sealos-runner] Cleaned up ${namespace}/${jobName}.`);
  } finally {
    if (kcPath) {
      rmSync(kcPath, { force: true });
    }
  }
}

async function main() {
  const action = process.argv[2];
  if (action === 'prepare') {
    await prepareRunner();
  } else if (action === 'cleanup') {
    await cleanupRunner();
  } else {
    console.error('Usage: node .github/scripts/sealos-runner.mjs <prepare|cleanup>');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
