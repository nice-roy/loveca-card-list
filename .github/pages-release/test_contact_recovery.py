"""Offline regression tests. All GitHub reads and writes use local fixtures."""
import hashlib
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / '.github/pages-preview'), str(ROOT / '.github/pages-release')]
import ledger
import reconcile
from reconcile_http import public_path


def release(target):
    return {'task': ledger.TASK, 'id': target['original_intent'],
            'sha': target['published_sha'], 'environment': ledger.ENVIRONMENT, 'payload': {}}


def recovery(record_id, target, run, sha, evidence, binding, snapshot, timestamp):
    payload = {'schema': ledger.RECOVERY_TASK, 'target': target, 'recovery_run': run,
               'recovery_attempt': 1, 'control_sha': sha, 'approval_sha256': evidence,
               'approval_binding': binding, 'snapshot_sha256': snapshot, 'verified_at': timestamp}
    return {'id': record_id, 'task': ledger.RECOVERY_TASK, 'environment': ledger.ENVIRONMENT,
            'sha': target['published_sha'], 'creator': {'login': 'github-actions[bot]'},
            'production_environment': True, 'transient_environment': False, 'payload': payload}


def historical():
    # Exact original approval and status bindings, captured before this migration.
    return recovery(7044074651, ledger.LEGACY_TARGET, 38429078305, ledger.LEGACY_CONTROL_SHA,
                    '1892fee8875c9c4ff3703d19476f34fe8d24f88b9a34bd4be27103fe8526c975',
                    'f526ae995267cc33a70c7d230b863af3e46944255a279868a434149d8e4d4885',
                    'c160cb766220ea1f4b5fba1ca9733057f18b56e66de6daed3ef331b56ffc66e4',
                    1791908960)


def simulated_contact():
    target = ledger.TARGET
    run, sha = 90000000001, 'd' * 40
    evidence = target['evidence_sha256']
    snapshot = {'cf_id': target['cf_id'], 'published_sha': target['published_sha'],
                'git_production_auto': False, 'git_preview_auto': 'none',
                'origin_sha256': target['origin_sha256'], 'functions': False}
    return recovery(target['original_intent'] + 1, target, run, sha, evidence,
                    ledger.recovery_binding(run, sha, evidence), ledger.digest_json(snapshot), 1)


class ContactRecovery(unittest.TestCase):
    def setUp(self):
        self.history = [historical(), release(ledger.LEGACY_TARGET)]
        self.pending = [release(ledger.TARGET), *self.history]
        self.fixed = simulated_contact()
        for module in (ledger, reconcile):
            self.enterContext(patch.object(module, 'gh', side_effect=AssertionError('unmocked read')))
        self.post = self.enterContext(patch.object(reconcile.Recorder, '_post',
                                                   side_effect=AssertionError('unexpected write')))

    def canonical(self, rows, record, statuses=None):
        p = record['payload']
        t = p['target']
        run = p['recovery_run']
        jobs = [dict(id=i, run_id=run, run_attempt=1, name=name, status='completed', conclusion='success')
                for i, name in enumerate(sorted(ledger.RECOVERY_JOBS), 1)]
        result = {'state': 'success', 'creator': record['creator'],
                  'description': 'reconcile:' + ledger.digest_json(p),
                  'log_url': f'https://github.com/{ledger.REPO}/actions/runs/{run}',
                  'environment_url': f"https://{t['cf_id'][:8]}.loveca-card-list.pages.dev"}
        responses = {f'/deployments?environment={ledger.ENVIRONMENT}': rows,
                     f'/actions/runs/{run}/attempts/1/jobs': jobs,
                     f"/deployments/{record['id']}/statuses": [result] if statuses is None else statuses}
        with patch.object(ledger, 'complete_list', side_effect=lambda path, *args: responses[path]), \
             patch.object(ledger, 'original_intent') as original, \
             patch.object(ledger, 'owner_approval') as approved, \
             patch.object(ledger, 'recovery_run') as checked_run:
            value = ledger.expected_canonical()
            original.assert_called_once_with(rows, t)
            approved.assert_called_once_with(run)
            checked_run.assert_called_once_with(run, p['control_sha'], completed=True,
                                                approval_sha=p['approval_sha256'], target=t)
            return value

    def test_old_recovery_retains_original_signature_and_canonical(self):
        self.assertEqual(self.canonical(self.history, self.history[0]),
                         {'id': 'c9860bc1-1be7-4cf4-9518-008206b1cc36',
                          'sha': 'ad057dc1b0afa4160f9535d1188ec392b8942de6'})

    def test_contact_is_new_canonical_only_after_success(self):
        rows = [self.fixed, *self.pending]
        with self.assertRaises(RuntimeError):
            self.canonical(rows, self.fixed, [])
        self.assertEqual(self.canonical(rows, self.fixed),
                         {'id': '121c776e-2d8b-40ed-b81b-394c96a03080',
                          'sha': 'e7f266a1bb0fbc7c1194bbb65557f3446ab63582'})

    def test_unresolved_latest_cannot_fall_back_to_history(self):
        with patch.object(ledger, 'complete_list', return_value=self.pending), \
             patch.object(ledger, 'provenance', side_effect=RuntimeError('failed publish')), \
             patch.object(ledger, 'validate_recovery') as old:
            with self.assertRaises(RuntimeError):
                ledger.expected_canonical()
            old.assert_not_called()

    def test_first_contact_check_accepts_archive_and_checks_failure_steps(self):
        steps = [{'name': name, 'conclusion': outcome} for name, outcome in [
            ('Read all gates; Production also records one-use intent', 'success'),
            ('One Wrangler publish; never rerun', 'success'),
            ('Verify served bytes, CSP, metadata and canonical', 'failure'),
            ('Read outcome after failure; no recovery writes', 'success')]]
        jobs = [dict(name='review', conclusion='success'), dict(name='approval', conclusion='success'),
                dict(name='publish', conclusion='failure', steps=steps)]
        with patch.object(ledger, 'complete_list', return_value=self.pending), \
             patch.object(ledger, 'original_intent') as original, patch.object(reconcile, 'run_identity'), \
             patch.object(reconcile, 'jobs_for', return_value=jobs):
            reconcile.unresolved()
            original.assert_called_once_with(self.pending)
        self.post.assert_not_called()

    def test_record_job_stops_before_post_with_partial_or_completed_record(self):
        for state in ([], [{'state': 'success'}]):
            with self.subTest(state=state):
                def listing(path, *args):
                    return state if '/statuses' in path else [self.fixed, *self.pending]
                with patch.object(ledger, 'complete_list', side_effect=listing), \
                     patch.object(reconcile, 'identity', return_value=(1, 'd' * 40, 'binding')), \
                     patch.object(reconcile, 'authorized'), patch.object(reconcile, 'capsule'), \
                     patch.object(reconcile, 'competitors'):
                    with self.assertRaisesRegex(RuntimeError, 'no longer latest'):
                        reconcile.record()
                self.post.assert_not_called()

    def test_duplicate_parent_and_changed_archive_rejected(self):
        another = dict(self.fixed, id=self.fixed['id'] + 1)
        with patch.object(ledger, 'complete_list', return_value=[another, self.fixed, *self.pending]):
            with self.assertRaisesRegex(RuntimeError, 'Duplicate recovery'):
                ledger.entries()
        self.history[0]['payload']['verified_at'] += 1
        with patch.object(ledger, 'complete_list', return_value=self.pending):
            with self.assertRaisesRegex(RuntimeError, 'Historical recovery payload'):
                ledger.entries()

    def test_uncertain_create_and_uncertain_status_are_never_retried(self):
        writer = reconcile.Recorder()
        self.post.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            writer.create(self.fixed['payload'])
        with self.assertRaisesRegex(RuntimeError, 'already attempted'):
            writer.create(self.fixed['payload'])
        self.post.assert_called_once()
        self.post.reset_mock()
        self.post.side_effect = [self.fixed, TimeoutError()]
        writer = reconcile.Recorder()
        writer.create(self.fixed['payload'])
        with self.assertRaises(TimeoutError):
            writer.success(self.fixed['payload'])
        with self.assertRaisesRegex(RuntimeError, 'not permitted'):
            writer.success(self.fixed['payload'])
        self.assertEqual(self.post.call_count, 2)

    def test_foreign_evidence_rejected(self):
        with self.assertRaisesRegex(RuntimeError, 'Unreviewed'):
            ledger.recovery_binding(1, 'd' * 40, ledger.LEGACY_TARGET['readiness_v1_sha256'])

    def test_reviewed_control_files_and_public_routes(self):
        for name, digest in ledger.RECOVERY_CODE.items():
            with self.subTest(name=name):
                raw = (ROOT / name).read_bytes().replace(b'\r\n', b'\n')
                self.assertEqual(hashlib.sha256(raw).hexdigest(), digest)
        for path in ('/', '/contact/', '/guide/', '/privacy/', '/camera/'):
            self.assertEqual(public_path(path[1:] + 'index.html'), path)
        self.assertEqual(public_path('assets/main.js'), '/assets/main.js')


if __name__ == '__main__':
    unittest.main()
