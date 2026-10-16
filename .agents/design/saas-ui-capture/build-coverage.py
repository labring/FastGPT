"""Join capture evidence with inventories while preserving unfinished review work."""

import csv
import json
import re
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

SOURCE = Path(__file__).resolve().parent
OUTPUT = Path('/Users/longnv/Downloads/FastGPT-SaaS-UI-20261015')
captures = json.loads((OUTPUT / 'session.json').read_text())['captures']
capture_ids = {item['id'] for item in captures}
assert len(capture_ids) == len(captures)
rows = []


def inventory(filename):
    """Read the existing UTF-8 inventory without interpreting its review status."""
    with (SOURCE / filename).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def add(row):
    """Keep discovery units separate from screenshot cases in the same matrix."""
    related = row.pop('related', ())
    assert set(related) <= capture_ids, row['id']
    rows.append({**row, 'capture_ids': '|'.join(related)})


heading_cases = inventory('heading-cases.csv')
heading_overrides = {row['id']: row for row in heading_cases}
assert len(heading_overrides) == len(heading_cases)
applied_headings = set()

for route in inventory('routes.csv'):
    related = [c['id'] for c in captures
               if route['route'] and urlsplit(c['route']).path == route['route']]
    status = ('entry_captured_states_pending' if related else 'pending_live_verification')
    if route['scope'] != 'tenant_or_public_candidate':
        status = 'out_of_scope' if route['scope'] == 'platform_out_of_scope' else 'process_reference'
    add(dict(id=route['route_id'], kind='route', title=route['route'], source=route['source_file'],
             status=status, related=related, note=route['query_or_component_states']))

for doc in inventory('documents.csv'):
    related = [c['id'] for c in captures if doc['source_file'] in c.get('document_ref', '')]
    add(dict(id=doc['document_id'], kind='document', title=doc['title'], source=doc['source_file'],
             status=doc['semantic_review'], related=related, note=doc['live_capture_status']))
    for index, heading in enumerate(json.loads(doc['heading_refs']), 1):
        identifier = f"{doc['document_id']}-H{index:03}"
        case = heading_overrides.get(identifier)
        if case:
            assert case['heading'] == heading['heading'], identifier
            assert case['status'] and case['note'], identifier
            applied_headings.add(identifier)
        add(dict(id=identifier, kind='document_heading', title=heading['heading'],
                 source=f"{doc['source_file']}:{heading['line']}",
                 status=case['status'] if case else 'pending_case_mapping',
                 related=case['capture_ids'].split('|') if case and case['capture_ids'] else (),
                 note=case['note'] if case else
                 'Heading candidate; applicability and individual interaction states require review.'))

assert applied_headings == set(heading_overrides), 'Unknown heading references'

for evidence in inventory('document-evidence.csv'):
    value = evidence['live_capture_status'].removeprefix('linked:')
    related = [part for part in value.split('|') if re.fullmatch(r'[A-Z]+-\d{3}', part)]
    add(dict(id=evidence['evidence_id'], kind='document_media', title=evidence['section'],
             source=f"{evidence['source_file']}:{evidence['line']}",
             status=evidence['live_capture_status'], related=related,
             note=f"{evidence['ui_classification']} | {evidence['reference']}"))

# Visual review and live capture completion are independent evidence dimensions.
media_statuses = {row['id']: row['status'] for row in rows if row['kind'] == 'document_media'}
assert all(media_statuses[item['evidence_id']] == item['live_capture_status']
           for item in inventory('document-evidence.csv'))

for asset in inventory('document-assets.csv'):
    add(dict(id=asset['asset_id'], kind='asset', title=asset['asset_file'], source=asset['asset_file'],
             status=asset['visual_classification'], note=asset['evidence_ids']))

for capture in captures:
    add(dict(id=capture['id'], kind='capture', title=capture['title'], source=capture.get('source_ref', ''),
             status=capture.get('coverage_status') or capture.get('status', 'captured_pending_review'),
             related=[capture['id']], note=capture.get('blocker_reason') or
             capture.get('review', 'pending_visual_review')))

assert len({row['id'] for row in rows}) == len(rows)
assert sum(row['kind'] == 'capture' for row in rows) == len(captures)
with (OUTPUT / 'coverage.csv').open('w', encoding='utf-8-sig', newline='') as stream:
    writer = csv.DictWriter(stream, fieldnames=rows[0].keys())
    writer.writeheader()
    writer.writerows(rows)
print(json.dumps({'rows': len(rows), 'units': dict(Counter(row['kind'] for row in rows)),
                  'path': str(OUTPUT / 'coverage.csv')}, ensure_ascii=False))
