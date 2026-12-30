# FastGPT documentation

The documentation uses Next.js, Fumadocs, and paired Chinese/English MDX content. The reader entrances are **Use FastGPT**, **Developers**, and **Deploy and Operate**. Plugin development belongs to Developers, team installation to Use FastGPT, and plugin service configuration to Deploy and Operate.

## Run locally

Use the repository's Node and pnpm versions. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --dir document dev
```

Set `FASTGPT_HOME_DOMAIN` in `document/.env.local` to `https://fastgpt.cn` or `https://fastgpt.io` to select the deployment's primary locale. The Chinese production owner is `https://doc.fastgpt.cn`; the English owner is `https://doc.fastgpt.io`. Local previews support both `/zh-CN/` and `/en/` paths.

## Write paired content

Content lives in `document/content/`. Pair `topic.mdx` with `topic.en.mdx`, and pair `meta.json` with `meta.en.json`. Keep technical prerequisites, procedures, examples, limits, and expected outcomes equivalent. English instructions must remain understandable when a shared screenshot uses Chinese labels.

Follow [the domain glossary](./CONTEXT.md). Use these page contracts:

- Task: goal, prerequisites, interface path and steps, expected outcome, troubleshooting, next task.
- Reference: responsibility, inputs, configuration, outputs, boundaries, verified example.
- Concept: object relationships, selection criteria, links to tasks and references.

Frontmatter supports `title`, `description`, `icon`, `draft`, `releaseTime`, `sidebarTag`, and `upgradeTags`. Setting `draft: true` excludes a locale page from routes, navigation, search, sitemap, static index, and LLM exports; run `pnpm --dir document initDocToc` when publishing a draft. Quote values containing a colon. Use `<Alert context="info">` from `@/components/docs/Alert` for reader notices and tips instead of plain Markdown `>` blockquotes (use `context="warning"` or `context="error"` only for warnings/risks). See [Screenshots and media](#screenshots-and-media) for image requirements.

```mdx
---
title: Choose an application type
description: Choose Chat Agent, Chat Agent V2, or Workflow for a task.
---

[Continue to your first workflow](/en/guide/getting-started/first-workflow)
```

Use explicit locale routes for internal content links. Preserve useful heading IDs when reorganizing sections. Existing links should reach the same topic or a precise successor. For a justified consolidation, add a direct permanent redirect in `document/middleware.ts` and update callers. Deployment YAML edits require explicit user confirmation.

## Screenshots and media

- Capture the full application screen with enough navigation context to locate the action. Mark the relevant controls with complete red outlines. Hide development overlays, extensions, internal addresses, credentials and personal data. Keep research captures separate from approved public assets.
- Store originals in `document/public/imgs/<topic>/`. Run `node document/script/prepareScreenshots.mjs` from the repository root. Prefer the optimized `/imgs/optimized/<topic>/<name>.png.webp` in MDX, retain the original for zoom and write descriptive alt text.
- Keep each committed original and optimized file at or below 200,000 bytes. Try resizing HiDPI captures to 1200–1500 pixels wide, tuning compression or changing format. Inspect text, values and outlines at reading size. If clarity would suffer, report the smallest readable size and suggest splitting the steps or agreeing on a size exception.

## Navigation and discovery

`content/meta.json` and `content/meta.en.json` own the three section roots. Fumadocs metadata supports cross-directory references, `...folder` expansion, and `!entry` exclusions. Put each substantive page in one section. The normalized source tree supplies sidebar, section selection, breadcrumbs, and adjacent-page navigation.

Keep historical release pages at their existing URLs with version-specific titles and descriptions. Current API task guides link to application-generated System OpenAPI and Dev API. Frozen handwritten parameters live in `content/openapi/legacy/` with reciprocal current-guide links.

Canonical URLs and language alternates use each locale's production host. The sitemap follows the configured primary locale; `/<locale>/llms.txt` exports the requested language. Search uses Fumadocs's locale-aware index.

## Validate changes

```bash
pnpm --dir document check:docs
pnpm --dir document test:checks
pnpm --dir document typecheck
pnpm --dir document build
```

The local checks include shell expansion of the API curl examples with a stubbed curl function; they make no API request.

For HTTP acceptance, start the site, then run:

```bash
DOCS_TEST_ORIGIN=http://localhost:3210 pnpm --dir document test:site
node document/script/check-doc-publication.mjs --base-url http://localhost:3210
```

For a production robots cache check, run the URL without a query string:

```bash
node document/script/check-doc-publication.mjs --robots-only --base-url https://doc.fastgpt.io
```

This reads the rule and shared-cache lifetime that crawlers actually receive. If the current release is serving but this check reports an old blocked response, purge only `https://doc.fastgpt.io/robots.txt` in Cloudflare, then rerun the same command. A new query string tests a different cache key and cannot verify the original one. The check does not purge any URL.

Use a browser to inspect both editions: first-task links, cross-directory section ownership, search results, language switching, keyboard access, mobile navigation, tables, and media. Production-host routing tests send explicit Host headers to the local server.

Reuse the [UTM attribution contract](./UTM_ATTRIBUTION.md) for links to the FastGPT marketing sites.
