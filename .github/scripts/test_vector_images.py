import hashlib
import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import vector_images as vi


class VectorImagesTest(unittest.TestCase):
    def test_plan_defaults(self):
        plan = vi.build_plan(
            target='all',
            pg_versions_raw='18.7',
            pgvector_apt_version='',
            milvus_tags_raw='v2.6.22,v2.5.16',
            verify_anonymous_pull_raw='true',
            owner_raw='LabRing',
        )
        self.assertEqual(plan['image_owner'], 'labring')
        self.assertEqual(plan['run_pg'], 'true')
        self.assertEqual(plan['run_milvus'], 'true')
        self.assertEqual(plan['verify_anonymous_pull'], 'true')
        self.assertEqual(
            plan['pg_release_matrix'], [{'pg_version': '18.7', 'pg_major': '18'}]
        )
        self.assertEqual(len(plan['pg_matrix']), 2)
        self.assertEqual(plan['milvus_tags'], ['v2.6.22', 'v2.5.16'])

    def test_plan_rejects_duplicate_major_candidates(self):
        with self.assertRaisesRegex(ValueError, 'Duplicate PostgreSQL major version 18'):
            vi.build_plan(
                target='pgvector',
                pg_versions_raw='18.6,18.7',
                pgvector_apt_version='',
                milvus_tags_raw='v2.6.22',
                verify_anonymous_pull_raw='true',
                owner_raw='labring',
            )

    def test_plan_allows_different_majors_and_deduplicates_exact(self):
        plan = vi.build_plan(
            target='pgvector',
            pg_versions_raw='18.7, 15, 18.7',
            pgvector_apt_version='0.8.7-2.pgdg13+1',
            milvus_tags_raw='',
            verify_anonymous_pull_raw='false',
            owner_raw='labring',
        )
        self.assertEqual(
            plan['pg_release_matrix'],
            [
                {'pg_version': '18.7', 'pg_major': '18'},
                {'pg_version': '15', 'pg_major': '15'},
            ],
        )
        self.assertEqual(len(plan['pg_matrix']), 4)
        self.assertEqual(plan['run_milvus'], 'false')

    def test_validate_pg_version_match(self):
        vi.validate_pg_version_match('18.7', '18.7')
        vi.validate_pg_version_match('15', '15.20')
        with self.assertRaisesRegex(ValueError, 'mismatch'):
            vi.validate_pg_version_match('18.6', '18.7')
        with self.assertRaisesRegex(ValueError, 'major version mismatch'):
            vi.validate_pg_version_match('15', '18.7')

    def test_extract_stage_digest_single_manifest_and_index(self):
        single = json.dumps({'config': {'digest': 'sha256:' + 'a' * 64}}).encode('utf-8')
        expected = 'sha256:' + hashlib.sha256(single).hexdigest()
        with mock.patch.object(vi, '_run_imagetools_raw', side_effect=[single, b'{}']):
            self.assertEqual(
                vi.extract_stage_digest('ghcr.io/labring/fastgpt-pg', 'ghcr.io/labring/fastgpt-pg:s', 'amd64'),
                expected,
            )

        child_digest = 'sha256:' + 'b' * 64
        index = json.dumps(
            {
                'manifests': [
                    {'digest': child_digest, 'platform': {'os': 'linux', 'architecture': 'arm64'}},
                    {'digest': 'sha256:' + 'c' * 64, 'platform': {'os': 'unknown', 'architecture': 'unknown'}},
                ]
            }
        ).encode('utf-8')
        with mock.patch.object(vi, '_run_imagetools_raw', side_effect=[index, b'{}']):
            self.assertEqual(
                vi.extract_stage_digest('ghcr.io/labring/fastgpt-pg', 'ghcr.io/labring/fastgpt-pg:s', 'arm64'),
                child_digest,
            )

    def test_verify_published_multiarch_handles_private_package(self):
        amd_d = 'sha256:' + '1' * 64
        arm_d = 'sha256:' + '2' * 64
        idx = json.dumps(
            {
                'manifests': [
                    {'digest': amd_d, 'platform': {'os': 'linux', 'architecture': 'amd64'}},
                    {'digest': arm_d, 'platform': {'os': 'linux', 'architecture': 'arm64'}},
                ]
            }
        ).encode('utf-8')

        def fake_raw(ref, *, anonymous=False):
            if anonymous:
                raise RuntimeError('denied: permission_denied')
            if '@' in ref:
                return b'{}'
            return idx

        with mock.patch.object(vi, '_run_imagetools_raw', side_effect=fake_raw):
            with mock.patch.object(vi.subprocess, 'run'):
                self.assertFalse(
                    vi.verify_published_multiarch(
                        image_ref='ghcr.io/labring/fastgpt-pg:18.7-pgvector0.8.7',
                        package_name='fastgpt-pg',
                        image_owner='labring',
                        require_anonymous=False,
                    )
                )
                with self.assertRaises(SystemExit) as cm:
                    vi.verify_published_multiarch(
                        image_ref='ghcr.io/labring/fastgpt-pg:18.7-pgvector0.8.7',
                        package_name='fastgpt-pg',
                        image_owner='labring',
                        require_anonymous=True,
                    )
                self.assertEqual(cm.exception.code, 1)

        def fake_public_raw(ref, *, anonymous=False):
            return b'{}' if '@' in ref else idx

        with mock.patch.object(vi, '_run_imagetools_raw', side_effect=fake_public_raw):
            with mock.patch.object(vi.subprocess, 'run'):
                self.assertTrue(
                    vi.verify_published_multiarch(
                        image_ref='ghcr.io/labring/milvus:v2.6.22',
                        package_name='milvus',
                        image_owner='labring',
                        require_anonymous=True,
                    )
                )

    def test_verify_published_multiarch_rejects_missing_arch(self):
        idx = json.dumps(
            {'manifests': [{'digest': 'sha256:' + '1' * 64, 'platform': {'os': 'linux', 'architecture': 'amd64'}}]}
        ).encode('utf-8')
        with mock.patch.object(vi, '_run_imagetools_raw', return_value=idx):
            with self.assertRaisesRegex(RuntimeError, 'missing required platform\\(s\\): linux/arm64'):
                vi.verify_published_multiarch(
                    image_ref='ghcr.io/labring/milvus:v2.6.22',
                    package_name='milvus',
                    image_owner='labring',
                    require_anonymous=True,
                )


if __name__ == '__main__':
    unittest.main()
