const TEST_PATH_PATTERNS = [
  /(^|\/)(test|tests|__tests__|__mocks__|e2e|cypress|playwright)(\/|$)/i,
  /\.(test|spec|e2e)\.[^/]+$/i,
  /(^|\/)([^/]+\.)?(vitest|jest|playwright|cypress)\.config\.[^/]+$/i,
  /(^|\/)tsconfig\.test\.json$/i,
  /(^|\/)\.env\.test(\.[^/]+)?$/i
];

const DOC_PATH_PATTERNS = [
  /(^|\/)(docs?|document|documentation)(\/|$)/i,
  /\.(md|mdx)$/i
];

export const SIZE_THRESHOLDS = [
  { max: 29, label: 'size/XS' },
  { max: 99, label: 'size/S' },
  { max: 499, label: 'size/M' },
  { max: 999, label: 'size/L' },
  { max: 1999, label: 'size/XL' },
  { max: Infinity, label: 'size/XXL' }
];

const SIZE_LABEL_REGEX = /^size\//i;

export function isExcludedFile(filename) {
  if (!filename) return false;
  const normalized = String(filename).replace(/\\/g, '/').replace(/^\.\//, '');
  return (
    TEST_PATH_PATTERNS.some((pattern) => pattern.test(normalized)) ||
    DOC_PATH_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

export function sizeLabelForLines(lines) {
  const safeLines = Math.max(0, Number.isFinite(lines) ? lines : 0);
  for (const tier of SIZE_THRESHOLDS) {
    if (safeLines <= tier.max) {
      return tier.label;
    }
  }
  return 'size/XXL';
}

function getFileLineChanges(file) {
  if (typeof file?.additions === 'number' || typeof file?.deletions === 'number') {
    return (file.additions ?? 0) + (file.deletions ?? 0);
  }
  return file?.changes ?? 0;
}

export function calculatePrSize(files) {
  let countedLines = 0;
  let excludedLines = 0;
  const countedFiles = [];
  const excludedFiles = [];

  for (const file of files ?? []) {
    const filename = file?.filename ?? '';
    const lineChanges = getFileLineChanges(file);
    if (isExcludedFile(filename)) {
      excludedLines += lineChanges;
      excludedFiles.push({ filename, lines: lineChanges });
    } else {
      countedLines += lineChanges;
      countedFiles.push({ filename, lines: lineChanges });
    }
  }

  return {
    targetLabel: sizeLabelForLines(countedLines),
    countedLines,
    excludedLines,
    totalLines: countedLines + excludedLines,
    countedFiles,
    excludedFiles
  };
}

async function listAllPullFiles(github, owner, repo, pullNumber) {
  if (typeof github.paginate === 'function') {
    return github.paginate(github.rest.pulls.listFiles, {
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100
    });
  }

  const allFiles = [];
  let page = 1;
  while (true) {
    const { data } = await github.rest.pulls.listFiles({
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100,
      page
    });
    allFiles.push(...data);
    if (data.length < 100) break;
    page += 1;
  }
  return allFiles;
}

async function listAllIssueLabels(github, owner, repo, issueNumber) {
  if (typeof github.paginate === 'function') {
    return github.paginate(github.rest.issues.listLabelsOnIssue, {
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100
    });
  }

  const { data } = await github.rest.issues.listLabelsOnIssue({
    owner,
    repo,
    issue_number: issueNumber,
    per_page: 100
  });
  return data;
}

async function writeSummary(core, pullNumber, result) {
  if (!core?.summary) return;
  core.summary
    .addHeading(`PR #${pullNumber} Size: \`${result.targetLabel}\``, 3)
    .addTable([
      [
        { data: 'Metric', header: true },
        { data: 'Lines', header: true },
        { data: 'Files', header: true }
      ],
      ['Counted (code/config)', String(result.countedLines), String(result.countedFiles.length)],
      ['Excluded (tests/docs)', String(result.excludedLines), String(result.excludedFiles.length)],
      ['Total', String(result.totalLines), String(result.countedFiles.length + result.excludedFiles.length)]
    ]);

  if (result.excludedFiles.length > 0) {
    const preview = result.excludedFiles.slice(0, 30).map((f) => `${f.filename} (${f.lines})`);
    if (result.excludedFiles.length > 30) {
      preview.push(`...and ${result.excludedFiles.length - 30} more`);
    }
    core.summary.addDetails('Excluded files', preview.join('\n'));
  }

  await core.summary.write();
}

export async function run({ github, context, core, pullNumber }) {
  const prNumber = Number(pullNumber ?? context?.payload?.pull_request?.number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid pull request number: ${pullNumber}`);
  }

  const { owner, repo } = context.repo;
  const files = await listAllPullFiles(github, owner, repo, prNumber);
  const result = calculatePrSize(files);

  const currentLabels = await listAllIssueLabels(github, owner, repo, prNumber);
  const existingSizeLabels = currentLabels
    .map((label) => label.name)
    .filter((name) => SIZE_LABEL_REGEX.test(name));

  let hasTargetLabel = false;
  for (const labelName of existingSizeLabels) {
    if (labelName === result.targetLabel) {
      hasTargetLabel = true;
      continue;
    }
    try {
      await github.rest.issues.removeLabel({
        owner,
        repo,
        issue_number: prNumber,
        name: labelName
      });
    } catch (error) {
      if (error?.status !== 404) {
        throw error;
      }
    }
  }

  if (!hasTargetLabel) {
    await github.rest.issues.addLabels({
      owner,
      repo,
      issue_number: prNumber,
      labels: [result.targetLabel]
    });
  }

  core?.info?.(
    `PR #${prNumber}: ${result.targetLabel} (counted=${result.countedLines}, excluded=${result.excludedLines})`
  );
  await writeSummary(core, prNumber, result);

  return result;
}
