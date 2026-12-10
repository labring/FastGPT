#!/usr/bin/env python3
"""Helper CLI for GitHub Actions workflow build-vector-images.yml."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

TARGET_CHOICES = {'all', 'pgvector', 'milvus'}
REQUIRED_PLATFORMS = ('linux/amd64', 'linux/arm64')
OWNER_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$')
PG_VERSION_RE = re.compile(r'^[0-9]+(?:\.[0-9]+)*$')
APT_VERSION_RE = re.compile(r'^[A-Za-z0-9.+~:-]{1,128}$')
MILVUS_TAG_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$')


def split_repo(image_ref: str) -> str:
    without_digest = image_ref.split('@', 1)[0]
    last_slash = without_digest.rfind('/')
    last_colon = without_digest.rfind(':')
    if last_colon > last_slash:
        return without_digest[:last_colon]
    return without_digest


def validate_pg_version_match(requested: str, actual: str) -> None:
    req = requested.strip()
    act = actual.strip()
    if not PG_VERSION_RE.fullmatch(req):
        raise ValueError(f'Invalid requested PostgreSQL version: {requested!r}')
    if not PG_VERSION_RE.fullmatch(act):
        raise ValueError(f'Invalid actual PostgreSQL version: {actual!r}')
    if '.' in req:
        if act != req:
            raise ValueError(f'PostgreSQL version mismatch: requested {req!r}, actual {act!r}')
    else:
        if not act.startswith(f'{req}.'):
            raise ValueError(
                f'PostgreSQL major version mismatch: requested major {req!r}, actual {act!r}'
            )


def build_plan(
    *,
    target: str,
    pg_versions_raw: str,
    pgvector_apt_version: str,
    milvus_tags_raw: str,
    verify_anonymous_pull_raw: str,
    owner_raw: str,
) -> dict[str, Any]:
    target = target.strip()
    if target not in TARGET_CHOICES:
        raise ValueError(f'Invalid target: {target}')

    image_owner = owner_raw.strip().lower()
    if not OWNER_RE.fullmatch(image_owner):
        raise ValueError(f'Invalid image_owner: {owner_raw!r}')

    apt_ver = pgvector_apt_version.strip()
    if apt_ver and not APT_VERSION_RE.fullmatch(apt_ver):
        raise ValueError(f'Invalid pgvector_apt_version: {apt_ver}')

    verify_anon = verify_anonymous_pull_raw.strip().lower()
    if verify_anon not in ('true', 'false'):
        raise ValueError(f'Invalid verify_anonymous_pull: {verify_anonymous_pull_raw!r}')

    run_pg = target in ('all', 'pgvector')
    run_milvus = target in ('all', 'milvus')

    pg_matrix: list[dict[str, str]] = []
    pg_release_matrix: list[dict[str, str]] = []
    if run_pg:
        versions = [v.strip() for v in pg_versions_raw.split(',') if v.strip()]
        if not versions:
            raise ValueError('pg_versions must not be empty when building pgvector')
        seen_versions: set[str] = set()
        seen_majors: dict[str, str] = {}
        for v in versions:
            if not PG_VERSION_RE.fullmatch(v) or len(v) > 32:
                raise ValueError(f'Invalid PostgreSQL version: {v}')
            if v in seen_versions:
                continue
            seen_versions.add(v)
            major = v.split('.', 1)[0]
            if major in seen_majors:
                raise ValueError(
                    f'Duplicate PostgreSQL major version {major}: '
                    f'{seen_majors[major]} and {v}. Specify at most one version per major.'
                )
            seen_majors[major] = v
            pg_release_matrix.append({'pg_version': v, 'pg_major': major})
            pg_matrix.append(
                {
                    'pg_version': v,
                    'pg_major': major,
                    'arch': 'amd64',
                    'runs_on': 'ubuntu-24.04',
                }
            )
            pg_matrix.append(
                {
                    'pg_version': v,
                    'pg_major': major,
                    'arch': 'arm64',
                    'runs_on': 'ubuntu-24.04-arm',
                }
            )

    milvus_tags: list[str] = []
    if run_milvus:
        tags = [t.strip() for t in milvus_tags_raw.split(',') if t.strip()]
        if not tags:
            raise ValueError('milvus_tags must not be empty when syncing milvus')
        seen_tags: set[str] = set()
        for t in tags:
            if not MILVUS_TAG_RE.fullmatch(t):
                raise ValueError(f'Invalid Milvus tag: {t}')
            if t in seen_tags:
                continue
            seen_tags.add(t)
            milvus_tags.append(t)

    return {
        'image_owner': image_owner,
        'run_pg': 'true' if run_pg else 'false',
        'pg_matrix': pg_matrix,
        'pg_release_matrix': pg_release_matrix,
        'pgvector_apt_version': apt_ver,
        'run_milvus': 'true' if run_milvus else 'false',
        'milvus_tags': milvus_tags,
        'verify_anonymous_pull': verify_anon,
    }


def _run_imagetools_raw(image_ref: str, *, anonymous: bool = False) -> bytes:
    cmd = ['docker', 'buildx', 'imagetools', 'inspect', '--raw', image_ref]
    if not anonymous:
        proc = subprocess.run(cmd, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if proc.returncode != 0:
            err = proc.stderr.decode('utf-8', errors='replace').strip()
            raise RuntimeError(f'imagetools inspect failed for {image_ref}: {err}')
        return proc.stdout

    with tempfile.TemporaryDirectory() as tmpdir:
        Path(tmpdir, 'config.json').write_text('{"auths":{}}\n', encoding='utf-8')
        env = os.environ.copy()
        env.pop('DOCKER_AUTH_CONFIG', None)
        env['DOCKER_CONFIG'] = tmpdir
        proc = subprocess.run(
            cmd, check=False, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
        if proc.returncode != 0:
            err = proc.stderr.decode('utf-8', errors='replace').strip()
            raise RuntimeError(f'anonymous imagetools inspect failed for {image_ref}: {err}')
        return proc.stdout


def extract_stage_digest(image_repo: str, stage_tag: str, expected_arch: str) -> str:
    raw = _run_imagetools_raw(stage_tag, anonymous=False)
    doc = json.loads(raw.decode('utf-8'))
    if 'manifests' in doc:
        matches = [
            m
            for m in doc['manifests']
            if m.get('platform', {}).get('os') == 'linux'
            and m.get('platform', {}).get('architecture') == expected_arch
        ]
        if len(matches) != 1 or not matches[0].get('digest'):
            raise RuntimeError(
                f'Expected single linux/{expected_arch} manifest for {stage_tag}, '
                f'got {len(matches)} matching entries'
            )
        digest = matches[0]['digest']
    else:
        if not doc.get('config', {}).get('digest'):
            raise RuntimeError(f'Unexpected manifest for {stage_tag}: missing config.digest')
        digest = 'sha256:' + hashlib.sha256(raw).hexdigest()

    if not re.fullmatch(r'sha256:[a-f0-9]{64}', digest):
        raise RuntimeError(f'Invalid computed digest: {digest}')

    # Confirm the exact digest is resolvable in registry
    _run_imagetools_raw(f'{image_repo}@{digest}', anonymous=False)
    return digest


def _inspect_multiarch_platforms(image_ref: str, *, anonymous: bool) -> list[str]:
    raw = _run_imagetools_raw(image_ref, anonymous=anonymous)
    doc = json.loads(raw.decode('utf-8'))
    manifests = doc.get('manifests')
    if not isinstance(manifests, list):
        raise RuntimeError(f'{image_ref} is not a multi-arch manifest list/index')

    platform_digests: dict[str, str] = {}
    for entry in manifests:
        plat = entry.get('platform') or {}
        os_name = plat.get('os')
        arch = plat.get('architecture')
        if not os_name or not arch or (os_name == 'unknown' and arch == 'unknown'):
            continue
        key = f'{os_name}/{arch}'
        if entry.get('digest'):
            platform_digests[key] = entry['digest']

    missing = [p for p in REQUIRED_PLATFORMS if p not in platform_digests]
    if missing:
        raise RuntimeError(
            f'{image_ref} missing required platform(s): {", ".join(missing)} '
            f'(found: {", ".join(sorted(platform_digests)) or "none"})'
        )

    repo = split_repo(image_ref)
    for req_plat in REQUIRED_PLATFORMS:
        _run_imagetools_raw(f'{repo}@{platform_digests[req_plat]}', anonymous=anonymous)

    return sorted(platform_digests)


def _append_step_summary(lines: list[str]) -> None:
    summary_path = os.environ.get('GITHUB_STEP_SUMMARY')
    if not summary_path:
        return
    with open(summary_path, 'a', encoding='utf-8') as fh:
        fh.write('\n'.join(lines) + '\n')


def verify_published_multiarch(
    *,
    image_ref: str,
    package_name: str,
    image_owner: str,
    require_anonymous: bool,
) -> bool:
    auth_platforms = _inspect_multiarch_platforms(image_ref, anonymous=False)
    print(f'[OK] Authenticated multi-arch inspect passed: {image_ref} ({", ".join(auth_platforms)})')

    subprocess.run(['docker', 'buildx', 'imagetools', 'inspect', image_ref], check=True)

    try:
        anon_platforms = _inspect_multiarch_platforms(image_ref, anonymous=True)
    except Exception as exc:
        settings_url = f'https://github.com/orgs/{image_owner}/packages/container/{package_name}/settings'
        msg = (
            f'Anonymous pull verification failed for {image_ref}: {exc}. '
            f'For first-time GHCR publish, change package visibility to Public at {settings_url} '
            f'and re-run failed jobs (or re-run with verify_anonymous_pull=true).'
        )
        _append_step_summary(
            [
                f'### GHCR Anonymous Verification: `{image_ref}`',
                f'- Authenticated multi-arch: PASS ({", ".join(auth_platforms)})',
                f'- Anonymous pull & dual-arch inspect: **FAILED** (`{exc}`)',
                f'- Action required: Set `{image_owner}/{package_name}` package visibility to **Public** ({settings_url}) and re-run failed jobs.',
                '',
            ]
        )
        if require_anonymous:
            print(f'::error::{msg}')
            raise SystemExit(1) from exc
        print(f'::warning::{msg}')
        return False

    print(f'[OK] Anonymous multi-arch inspect passed: {image_ref} ({", ".join(anon_platforms)})')
    _append_step_summary(
        [
            f'### GHCR Anonymous Verification: `{image_ref}`',
            f'- Authenticated multi-arch: PASS ({", ".join(auth_platforms)})',
            f'- Anonymous pull & dual-arch inspect: **PASS** ({", ".join(anon_platforms)})',
            '',
        ]
    )
    return True


def _write_github_output(plan: dict[str, Any]) -> None:
    lines = [
        f"image_owner={plan['image_owner']}",
        f"run_pg={plan['run_pg']}",
        f"pg_matrix={json.dumps(plan['pg_matrix'])}",
        f"pg_release_matrix={json.dumps(plan['pg_release_matrix'])}",
        f"pgvector_apt_version={plan['pgvector_apt_version']}",
        f"run_milvus={plan['run_milvus']}",
        f"milvus_tags={json.dumps(plan['milvus_tags'])}",
        f"verify_anonymous_pull={plan['verify_anonymous_pull']}",
    ]
    out_path = os.environ.get('GITHUB_OUTPUT')
    if out_path:
        with open(out_path, 'a', encoding='utf-8') as fh:
            fh.write('\n'.join(lines) + '\n')
    else:
        print('\n'.join(lines))


def main() -> int:
    parser = argparse.ArgumentParser(description='build-vector-images workflow helpers')
    sub = parser.add_subparsers(dest='cmd', required=True)

    sub.add_parser('plan')

    chk = sub.add_parser('check-pg-version')
    chk.add_argument('--requested', required=True)
    chk.add_argument('--actual', required=True)

    stg = sub.add_parser('verify-stage-manifest')
    stg.add_argument('--repo', required=True)
    stg.add_argument('--stage-tag', required=True)
    stg.add_argument('--arch', required=True)

    ver = sub.add_parser('verify-multiarch')
    ver.add_argument('--image-ref', required=True)
    ver.add_argument('--package-name', required=True)
    ver.add_argument('--owner', required=True)
    ver.add_argument('--require-anonymous', choices=('true', 'false'), required=True)

    args = parser.parse_args()

    if args.cmd == 'plan':
        try:
            plan = build_plan(
                target=os.environ['INPUT_TARGET'],
                pg_versions_raw=os.environ['INPUT_PG_VERSIONS'],
                pgvector_apt_version=os.environ['INPUT_PGVECTOR_APT_VERSION'],
                milvus_tags_raw=os.environ['INPUT_MILVUS_TAGS'],
                verify_anonymous_pull_raw=os.environ['INPUT_VERIFY_ANONYMOUS_PULL'],
                owner_raw=os.environ['INPUT_OWNER'],
            )
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
        _write_github_output(plan)
        return 0

    if args.cmd == 'check-pg-version':
        try:
            validate_pg_version_match(args.requested, args.actual)
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
        print(f'[OK] PostgreSQL version verified: requested={args.requested}, actual={args.actual}')
        return 0

    if args.cmd == 'verify-stage-manifest':
        print(extract_stage_digest(args.repo, args.stage_tag, args.arch))
        return 0

    if args.cmd == 'verify-multiarch':
        verify_published_multiarch(
            image_ref=args.image_ref,
            package_name=args.package_name,
            image_owner=args.owner.lower(),
            require_anonymous=args.require_anonymous == 'true',
        )
        return 0

    raise SystemExit(f'Unknown command: {args.cmd}')


if __name__ == '__main__':
    raise SystemExit(main())
