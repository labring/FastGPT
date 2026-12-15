#!/usr/bin/env node
/**
 * Wait for a Kubernetes Deployment rollout pinned to the exact revision carrying the target image.
 * Prevents overlapping or out-of-band deployments from satisfying `kubectl rollout status` on behalf
 * of a different image release before post-deploy sitemap diffing.
 *
 * Usage:
 *   node document/script/wait-docs-rollout.mjs --deployment <name> --container <name> --image <image> [--timeout 300]
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const REVISION_ANNOTATION = 'deployment.kubernetes.io/revision';
const KUBECTL_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_ROLLOUT_TIMEOUT_SECONDS = 300;
const DEFAULT_RECONCILE_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function getContainerImage(podSpec, containerName) {
  const containers = podSpec?.containers;
  if (!Array.isArray(containers)) return undefined;
  const match = containers.find((container) => container?.name === containerName);
  return typeof match?.image === 'string' ? match.image : undefined;
}

function parsePositiveRevision(annotations) {
  const raw = annotations?.[REVISION_ANNOTATION];
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw.trim())) {
    return null;
  }
  return raw.trim();
}

function isReplicaSetOwnedByDeployment(replicaSet, deployment) {
  const deploymentUid = deployment?.metadata?.uid;
  const deploymentName = deployment?.metadata?.name;
  const owners = replicaSet?.metadata?.ownerReferences;
  if (!Array.isArray(owners)) return false;
  return owners.some((owner) => {
    if (owner?.kind !== 'Deployment') return false;
    if (deploymentUid && owner?.uid) return owner.uid === deploymentUid;
    return Boolean(deploymentName && owner?.name === deploymentName);
  });
}

/**
 * Inspect live Deployment + ReplicaSet metadata and return the rollout revision only when:
 * 1. The Deployment's target container still specifies `targetImage`,
 * 2. The Deployment controller has observed the current `metadata.generation`,
 * 3. The Deployment carries a valid positive integer revision annotation, and
 * 4. An owned ReplicaSet for that exact revision carries `targetImage`.
 */
export function findMatchingRolloutRevision({
  deployment,
  replicaSets,
  containerName,
  targetImage
}) {
  const currentImage = getContainerImage(deployment?.spec?.template?.spec, containerName);
  if (currentImage !== targetImage) {
    return {
      status: 'image_mismatch',
      currentImage: currentImage ?? null,
      revision: null
    };
  }

  const generation = deployment?.metadata?.generation;
  const observedGeneration = deployment?.status?.observedGeneration;
  if (
    typeof generation !== 'number' ||
    typeof observedGeneration !== 'number' ||
    observedGeneration < generation
  ) {
    return { status: 'waiting_generation', currentImage, revision: null };
  }

  const revision = parsePositiveRevision(deployment?.metadata?.annotations);
  if (!revision) {
    return { status: 'waiting_revision', currentImage, revision: null };
  }

  const items = Array.isArray(replicaSets) ? replicaSets : [];
  const matchingRs = items.find((rs) => {
    if (!isReplicaSetOwnedByDeployment(rs, deployment)) return false;
    if (parsePositiveRevision(rs?.metadata?.annotations) !== revision) return false;
    return getContainerImage(rs?.spec?.template?.spec, containerName) === targetImage;
  });

  if (!matchingRs) {
    return { status: 'waiting_replicaset', currentImage, revision };
  }

  return { status: 'matched', currentImage, revision };
}

function runKubectl(args, { timeoutMs = 30_000 } = {}) {
  return execFileSync('kubectl', args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: KUBECTL_MAX_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function readKubectlJson(args, execKubectl) {
  const raw = execKubectl(args);
  return JSON.parse(raw);
}

export async function waitForPinnedRollout({
  deploymentName,
  containerName,
  targetImage,
  timeoutSeconds = DEFAULT_ROLLOUT_TIMEOUT_SECONDS,
  reconcileTimeoutMs = DEFAULT_RECONCILE_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  execKubectl = runKubectl
}) {
  const deadline = Date.now() + reconcileTimeoutMs;
  let resolvedRevision = null;
  let lastStatus = 'waiting_generation';

  while (true) {
    const deployment = readKubectlJson(
      ['get', `deployment/${deploymentName}`, '-o', 'json'],
      execKubectl
    );
    const rsList = readKubectlJson(['get', 'rs', '-o', 'json'], execKubectl);
    const check = findMatchingRolloutRevision({
      deployment,
      replicaSets: rsList?.items ?? [],
      containerName,
      targetImage
    });

    if (check.status === 'image_mismatch') {
      throw new Error(
        `Deployment/${deploymentName} container "${containerName}" image is "${check.currentImage}", expected "${targetImage}" (likely superseded by another rollout)`
      );
    }

    if (check.status === 'matched') {
      resolvedRevision = check.revision;
      break;
    }

    lastStatus = check.status;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for Deployment/${deploymentName} to reconcile target image "${targetImage}" (last state: ${lastStatus})`
      );
    }
    await sleep(pollIntervalMs);
  }

  execKubectl(
    [
      'rollout',
      'status',
      `deployment/${deploymentName}`,
      `--revision=${resolvedRevision}`,
      `--timeout=${timeoutSeconds}s`
    ],
    { timeoutMs: (timeoutSeconds + 30) * 1000 }
  );

  // Confirm the deployment was not overwritten by another release while rollout status was running.
  const finalDeployment = readKubectlJson(
    ['get', `deployment/${deploymentName}`, '-o', 'json'],
    execKubectl
  );
  const finalImage = getContainerImage(finalDeployment?.spec?.template?.spec, containerName);
  const finalRevision = parsePositiveRevision(finalDeployment?.metadata?.annotations);
  if (finalImage !== targetImage || finalRevision !== resolvedRevision) {
    throw new Error(
      `Deployment/${deploymentName} drifted after rollout (expected image="${targetImage}" revision=${resolvedRevision}, observed image="${finalImage ?? 'unknown'}" revision=${finalRevision ?? 'unknown'})`
    );
  }

  return { revision: resolvedRevision, image: targetImage };
}

function parsePositiveIntegerFlag(raw, name) {
  const text = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error(`${name} must be a positive integer`);
  }
  return Number(text);
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      deployment: { type: 'string' },
      container: { type: 'string' },
      image: { type: 'string' },
      timeout: { type: 'string' }
    }
  });

  if (!values.deployment || !values.container || !values.image) {
    throw new Error('Required flags: --deployment <name> --container <name> --image <image>');
  }
  const timeoutSeconds =
    values.timeout !== undefined
      ? parsePositiveIntegerFlag(values.timeout, '--timeout')
      : DEFAULT_ROLLOUT_TIMEOUT_SECONDS;

  const result = await waitForPinnedRollout({
    deploymentName: values.deployment,
    containerName: values.container,
    targetImage: values.image,
    timeoutSeconds,
    ...options
  });

  console.log(
    `[docs-rollout] deployment=${values.deployment} revision=${result.revision} image=${result.image} status=ready`
  );
  return 0;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`[docs-rollout] ${error.message}`);
      process.exitCode = 1;
    }
  );
}
