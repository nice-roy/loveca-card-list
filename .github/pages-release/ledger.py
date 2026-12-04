"""Trusted GitHub deployment ledger. CF access remains GET-only here.

Only release.py's Production preflight/postflight call begin()/finish().
Read consumers accept the latest ledger entry, never an older convenient success.
"""
import json
import os
import re
import time
import urllib.error
import urllib.request

from guard import REPO, OWNER, PRODUCTION_ID, PRODUCTION_SHA, gh, require, strict_json

ENVIRONMENT = 'pages-production'
TASK = 'loveca-pages-release-v1'
WORKFLOW = '.github/workflows/pages-production.yml'
UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'


def entries():
    return all_entries()


def provenance(entry, completed=True):
    require(entry['creator']['login'] == 'github-actions[bot]', 'Untrusted ledger creator')
    require(entry['environment'] == ENVIRONMENT and entry['task'] == TASK,
            'Wrong ledger environment/task')
    require(entry['production_environment'] is True, 'Not a Production record')
    payload = entry['payload']
    if isinstance(payload, str):
        payload = strict_json(payload.encode())
    require(payload['schema'] == 1 and type(payload['release_run']) is int,
            'Invalid ledger payload')
    run = gh(f"/actions/runs/{payload['release_run']}")
    require(run['path'] == WORKFLOW and run['event'] == 'workflow_dispatch'
            and run['head_branch'] == 'main' and run['run_attempt'] == 1,
            'Wrong release workflow/attempt')
    require(run['repository']['full_name'] == REPO
            and run['head_repository']['full_name'] == REPO,
            'Foreign release run')
    require(run['actor']['login'] == OWNER and run['triggering_actor']['login'] == OWNER,
            'Wrong release actor')
    require(run['head_sha'] == entry['sha'] == payload['candidate_sha'],
            'Ledger source mismatch')
    if completed:
        # A successful status can precede run completion by a few seconds.
        for _ in range(6):
            if run['status'] == 'completed':
                break
            time.sleep(2)
            run = gh(f"/actions/runs/{payload['release_run']}")
        require(run['status'] == 'completed' and run['conclusion'] == 'success'
                and run['run_attempt'] == 1, 'Release run not successfully completed')
    return payload


def normal_expected_canonical(records=None):
    records = entries() if records is None else records
    if not records:
        return {'id': PRODUCTION_ID, 'sha': PRODUCTION_SHA}
    latest = records[0]
    payload = provenance(latest)
    statuses = complete_list(f"/deployments/{latest['id']}/statuses")
    require(bool(statuses), 'Unresolved release intent')
    status = statuses[0]
    require(status['state'] == 'success'
            and status['creator']['login'] == 'github-actions[bot]',
            'Latest release is not a trusted success; STOP, no fallback')
    match = re.fullmatch(r'cf:(' + UUID + r');manifest:([0-9a-f]{64})', status['description'])
    require(match is not None and match[2] == payload['manifest_sha256'], 'Invalid release receipt')
    require(status['log_url'] == f"https://github.com/{REPO}/actions/runs/{payload['release_run']}",
            'Receipt provenance mismatch')
    require(status['environment_url'] == f'https://{match[1][:8]}.loveca-card-list.pages.dev',
            'Receipt URL mismatch')
    return {'id': match[1], 'sha': payload['candidate_sha']}


def write(path, body):
    # No retries for a mutation. An uncertain response requires investigation.
    require(os.environ.get('GITHUB_JOB') == 'publish', 'Ledger writes only in publish job')
    require(os.environ.get('GITHUB_EVENT_NAME') == 'workflow_dispatch'
            and os.environ.get('GITHUB_RUN_ATTEMPT') == '1', 'No ledger reruns')
    token = os.environ.get('GH_TOKEN', '')
    require(re.fullmatch(r'[A-Za-z0-9._~+/-]+=*', token) is not None, 'Missing GitHub token')
    request = urllib.request.Request('https://api.github.com/repos/' + REPO + path,
        data=json.dumps(body).encode(), method='POST', headers={
            'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
            'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10'})
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as response:
            require(response.status == 201, 'Unexpected ledger write status')
            data = response.read(1024 * 1024 + 1)
            require(len(data) <= 1024 * 1024, 'Ledger response too large')
            return strict_json(data)
    except Exception:
        raise RuntimeError('Ledger write failed/unknown; do not retry or publish again') from None


def begin(payload):
    require(not any(d['sha'] == payload['candidate_sha'] for d in entries()),
            'This SHA already has a Production intent; do not republish')
    result = write('/deployments', {
        'ref': payload['candidate_sha'], 'auto_merge': False,
        # Actions workflow/job identity is explicitly checked by release.py;
        # this API's legacy status contexts are not a replacement quality gate.
        'required_contexts': [], 'environment': ENVIRONMENT, 'task': TASK,
        'production_environment': True, 'transient_environment': False,
        'description': 'Approved exact Pages artifact; one publish attempt', 'payload': payload})
    require(result['sha'] == payload['candidate_sha'], 'Ledger changed source')
    return result['id']


def finish(intent_id, deployment_id, manifest):
    require(re.fullmatch(UUID, deployment_id) is not None, 'Invalid CF deployment ID')
    return write(f'/deployments/{intent_id}/statuses', {
        'state': 'success', 'auto_inactive': False, 'environment': ENVIRONMENT,
        'environment_url': f'https://{deployment_id[:8]}.loveca-card-list.pages.dev',
        'log_url': f"https://github.com/{REPO}/actions/runs/{os.environ['GITHUB_RUN_ID']}",
        'description': f'cf:{deployment_id};manifest:{manifest}'})

# W5.9 review candidate. A single explicitly scoped recovery; never a general
# exception to normal release success requirements. No mutations in this section.
import base64
import hashlib
from pathlib import Path

RECOVERY_TASK = 'loveca-pages-reconcile-v1'
RECOVERY_WORKFLOW = '.github/workflows/pages-reconcile.yml'
RECOVERY_JOBS = {'review', 'approval', 'verify-current', 'record', 'audit-current'}
LEGACY_TARGET = {
    'original_intent': 6993075950,
    'original_run': 38124420795,
    'original_attempt': 1,
    'published_sha': 'ad057dc1b0afa4160f9535d1188ec392b8942de6',
    'cf_id': 'c9860bc1-1be7-4cf4-9518-008206b1cc36',
    'candidate_run': 37818642927, 'candidate_attempt': 1,
    'artifact_id': 11568840660,
    'artifact_digest': 'f0bba0bbb0e0c201dade5a3b0cd30c1b4bcfb56f3b39805d9bff54521d1a3630',
    'manifest_sha256': '47dcdc50c5ffb7104803cf7928f37b8bdf290fb94a64a6de3aecd373c6d92276',
    'receipt_artifact': 11568172225,
    'receipt_zip_digest': 'ebd0821e9adb00664ed8f266b61d6549e36b61993ef0caec62f6058ef32c77a5',
    'receipt_sha256': '9eeaeebbe79c5ab13cfb3520a15bcbfe3072f0f746e0824188e347f5c41294c9',
    'origin_sha256': '27e2288079d02715db362e109eb5a7eaa3031ed3fbf660dcc3f8ee727814d29d',
    'readiness_v1_sha256': 'd7763213d623ac72b3d85a22e9574ade825823cc2185b92d0821b6a695282f55',
    'diagnostic_run': 38133480378,
    'diagnostic_sha': '6bc22040e85ca40d2ffaa1bb72f6f49666275248',
    'http_results_sha256': '708b4e506d8e53b60cf027bb77c58b2d662941b6479f1aa5afbc8196d0c0cc18',
}
# Filled mechanically by the local candidate builder, not by dispatch inputs.
# These hashes bind the recovery workflow and its executable verifier to review.
LEGACY_CODE = {'.github/workflows/pages-reconcile.yml': '7ee9c2eabdde2a63cec225381c4fcef1bf60724f3dd05bd56c9de3b73d97503b', '.github/pages-release/reconcile.py': '4c404d61883cd4e84298802e7847828adccc9433a850e47fe480e31c45be856f', '.github/pages-release/reconcile_http.py': 'be9ee5259a8ab68fc9d131c627f1715411f0e555f41a3290de53ed5229b0644e', '.github/pages-release/package.py': 'fa155b7810e5f8761b131eac6559ae9188f812f235a131c06a86f229841bf7be', '.github/pages-preview/artifact.py': '603af8ef3f224cd3a06f77c4b2ebf0193e5d5f50bfb0c3555631995eb1128d71', '.github/pages-preview/guard.py': 'ee8c9907ed42d4a2b541e03ec42ea53dbadac49605901dc940244e446d14f96d'}

LEGACY_RECORD_ID = 7044074651
LEGACY_PAYLOAD_SHA256 = '83298bb5b4f063d1d9263e06e269155c9cf68d37094a830242b2eda7f31c768e'
LEGACY_CONTROL_SHA = 'cf061ca2663c1964bf0dc89ae9dfb681b3b24c65'
LEGACY_LEDGER_SHA256 = 'bbc1e0bb942995c197138b1ee2b8ff73beb69af3cf3855ce8728339254a73564'

TARGET = {
    'original_intent': 8278929436,
    'original_run': 47283762687,
    'original_attempt': 1,
    'published_sha': 'e7f266a1bb0fbc7c1194bbb65557f3446ab63582',
    'cf_id': '121c776e-2d8b-40ed-b81b-394c96a03080',
    'candidate_run': 47283145943, 'candidate_attempt': 1,
    'artifact_id': 15816751099,
    'artifact_digest': 'e6f03eee2f269dc8b12410984ce3eb20317c9526d4eb60be09c38ad1671a8913',
    'manifest_sha256': 'c94a039558f203b38e8168a26e26446572a3a91c06e6fb48b903c491d5ffdfe9',
    'receipt_artifact': 15815959087,
    'receipt_zip_digest': '468c2515e6b83236f41c6a0ec4294fff5e187bb63aa030aefc2517932b1aa047',
    'receipt_sha256': 'd511c2c9696aa5105bdf10a4fca7ffc6c585dcffc40db53b6e08bac42793f55d',
    'origin_sha256': '27e2288079d02715db362e109eb5a7eaa3031ed3fbf660dcc3f8ee727814d29d',
    'readiness_v1_sha256': 'cff41f132fd0b4514ff4c638dbb5e77111c42c77837c1374707e8b2c2dfa4804',
    'previous': {'id': '34c4abd0-22e2-4227-9898-946add6a4ddb',
                 'sha': '478f0cf29945360cdf9a6f8ceb86a45e4fc6698e'},
    'evidence_sha256': 'abd4c23bd99e85edfdb7afde74425c21ef28531730b1937fc7eb2061ca9650b6',
}
RECOVERY_CODE = {
    '.github/workflows/pages-reconcile.yml': '8597a8bed7c7ab681f241751d10bc35de8165134ca86545dedb081a57f785563',
    '.github/pages-release/reconcile.py': 'fc18adfd69ee50952eb6b561e329540fa5eb7811e573956c5fc0923e6b22b912',
    '.github/pages-release/reconcile_http.py': 'cdca3b327b9066ba05b1ee59194810b3ebdf5c0319c4dc6d35d441eeb8d1f1bc',
    '.github/pages-release/package.py': 'dbddd312611fcb954403cca4fbf86a924f74a84ad30770339cfbf3ead3918582',
    '.github/pages-preview/artifact.py': '603af8ef3f224cd3a06f77c4b2ebf0193e5d5f50bfb0c3555631995eb1128d71',
    '.github/pages-preview/guard.py': 'ee8c9907ed42d4a2b541e03ec42ea53dbadac49605901dc940244e446d14f96d',
    '.github/pages-release/contact-recovery.txt': 'abd4c23bd99e85edfdb7afde74425c21ef28531730b1937fc7eb2061ca9650b6',
}


def digest_json(value):
    return hashlib.sha256((json.dumps(value, sort_keys=True, separators=(',', ':'),
                                     ensure_ascii=True) + '\n').encode()).hexdigest()


def complete_list(path, key=None, limit=10, size=100):
    """A terminal short page (or exact stable total) is mandatory; no fallback."""
    rows, seen, total = [], set(), None
    for page in range(1, limit + 1):
        result = gh(path + ('&' if '?' in path else '?') + f'per_page={size}&page={page}')
        batch = result if key is None else result[key]
        require(isinstance(batch, list) and len(batch) <= size, 'Recovery listing malformed')
        if key is not None:
            count = result['total_count']
            require(type(count) is int and 0 <= count <= limit * size,
                    'Recovery listing exceeds bound')
            require(total is None or total == count, 'Recovery listing changed')
            total = count
        for row in batch:
            rid = row['id']
            require(type(rid) is int and rid > 0 and rid not in seen, 'Duplicate/invalid listing ID')
            seen.add(rid)
            rows.append(row)
        if total is not None:
            require(len(rows) <= total, 'Contradictory listing count')
            if len(rows) == total:
                return rows
            require(len(batch) == size, 'Incomplete recovery listing')
        elif len(batch) < size:
            return rows
    raise RuntimeError('Recovery pagination incomplete; STOP')


def all_entries():
    rows = complete_list(f'/deployments?environment={ENVIRONMENT}')
    release_shas, recovered = set(), set()
    for row in rows:
        require(row['environment'] == ENVIRONMENT
                and row['task'] in (TASK, RECOVERY_TASK), 'Unknown ledger type; STOP')
        p = row['payload']
        if isinstance(p, str):
            p = strict_json(p.encode())
        require(isinstance(p, dict), 'Invalid ledger payload')
        if row['task'] == TASK:
            require(row['sha'] not in release_shas, 'Duplicate release source')
            release_shas.add(row['sha'])
        else:
            require(p.get('schema') == RECOVERY_TASK, 'Unknown recovery schema')
            parent = p.get('target', {}).get('original_intent')
            require(type(parent) is int and parent not in recovered, 'Duplicate recovery; STOP')
            if row['id'] == LEGACY_RECORD_ID:
                require(digest_json(p) == LEGACY_PAYLOAD_SHA256, 'Historical recovery payload differs')
            else:
                require(digest_json(p['target']) == digest_json(TARGET)
                        and row['sha'] == TARGET['published_sha'], 'Unknown recovery target')
            recovered.add(parent)
    return sorted(rows, key=lambda row: row['id'], reverse=True)


def recovery_run(run_id, control_sha, completed=False, approval_sha=None, target=TARGET):
    require(type(run_id) is int and run_id > 0
            and re.fullmatch(r'[0-9a-f]{40}', control_sha) is not None, 'Invalid recovery identity')
    r = gh(f'/actions/runs/{run_id}')
    require(re.fullmatch(r'[0-9a-f]{64}', approval_sha or '') is not None
            and r['display_title'] == f"Reconcile {target['original_intent']} {approval_sha} {control_sha}",
            'Recovery dispatch approval/title mismatch')
    require(r['id'] == run_id and type(r['run_attempt']) is int and r['run_attempt'] == 1
            and r['path'] == RECOVERY_WORKFLOW and r['event'] == 'workflow_dispatch'
            and r['head_branch'] == 'main' and r['head_sha'] == control_sha,
            'Wrong recovery run/workflow/control SHA')
    for k in ('repository', 'head_repository'):
        require(r[k]['full_name'] == REPO and r[k]['id'] == 1354007978
                and r[k]['fork'] is False, 'Foreign recovery repository')
    require(r['actor']['login'] == OWNER and r['triggering_actor']['login'] == OWNER,
            'Wrong recovery actor')
    if completed:
        require(r['status'] == 'completed' and r['conclusion'] == 'success',
                'Recovery run not successfully completed; STOP')
    else:
        require(r['status'] == 'in_progress' and r['conclusion'] is None,
                'Recovery run is not active')
    # Bind the shared security code too, without a self-referential embedded hash.
    # Subsequent app-only main changes are fine; a ledger implementation change
    # requires an explicit historical-trust migration, never silent acceptance.
    b = gh(f'/contents/.github/pages-release/ledger.py?ref={control_sha}')
    require(b['type'] == 'file' and b['encoding'] == 'base64', 'Missing ledger source')
    code = base64.b64decode(b['content'])
    if target is LEGACY_TARGET:
        require(control_sha == LEGACY_CONTROL_SHA and hashlib.sha256(code).hexdigest() == LEGACY_LEDGER_SHA256,
                'Historical recovery implementation differs')
        pins = LEGACY_CODE
    else:
        require(target is TARGET and code == Path(__file__).read_bytes(), 'Recovery ledger implementation differs')
        pins = RECOVERY_CODE
    for path, expected in pins.items():
        b = gh(f'/contents/{path}?ref={control_sha}')
        require(b['type'] == 'file' and b['encoding'] == 'base64', 'Recovery control unavailable')
        raw = base64.b64decode(b['content'], validate=False)
        require(hashlib.sha256(raw).hexdigest() == expected, 'Unreviewed recovery code')
    return r


def owner_approval(run_id, require_job=True):
    reviews = gh(f'/actions/runs/{run_id}/approvals')
    require(isinstance(reviews, list), 'Approval history unavailable')
    matches = [r for r in reviews if any(e['name'] == ENVIRONMENT for e in r['environments'])]
    require(len(matches) == 1 and matches[0]['state'] == 'approved'
            and matches[0]['user']['login'] == OWNER, 'Same-run owner approval missing')
    if require_job:
        jobs = complete_list(f'/actions/runs/{run_id}/attempts/1/jobs', 'jobs')
        matches = [j for j in jobs if j['name'] == 'approval']
        require(len(matches) == 1 and matches[0]['run_id'] == run_id
                and matches[0]['run_attempt'] == 1 and matches[0]['status'] == 'completed'
                and matches[0]['conclusion'] == 'success', 'Approval job incomplete')


def original_intent(rows, target=TARGET):
    matches = [r for r in rows if r['id'] == target['original_intent']]
    require(len(matches) == 1, 'Original intent missing/duplicate')
    row = matches[0]
    p = provenance(row, completed=False)  # ONLY this exact known failed release.
    expected = {'schema': 1, 'release_run': target['original_run'],
        'candidate_sha': target['published_sha'], 'candidate_run': target['candidate_run'],
        'artifact_id': target['artifact_id'], 'artifact_digest': target['artifact_digest'],
        'manifest_sha256': target['manifest_sha256'],
        'previous': target.get('previous', {'id': PRODUCTION_ID, 'sha': PRODUCTION_SHA}),
        'readiness_evidence_sha256': target['readiness_v1_sha256']}
    require(digest_json(p) == digest_json(expected), 'Original intent binding differs')
    r = gh(f"/actions/runs/{target['original_run']}")
    require(r['id'] == target['original_run'] and type(r['run_attempt']) is int
            and r['run_attempt'] == 1 and r['status'] == 'completed' and r['conclusion'] == 'failure'
            and r['repository']['id'] == 1354007978 and r['repository']['fork'] is False
            and r['head_repository']['id'] == 1354007978 and r['head_repository']['fork'] is False,
            'Original failure identity changed')
    owner_approval(target['original_run'])
    # This candidate handles an untouched, status-less intent only. Its actual
    # raw status state is an execution prerequisite, NOT inferred from the UI.
    statuses = complete_list(f"/deployments/{target['original_intent']}/statuses")
    require(statuses == [], 'Original raw statuses require separate review')
    return row


def recovery_binding(run_id, control_sha, approval_sha, target=TARGET):
    if target is TARGET:
        require(approval_sha == target['evidence_sha256'], 'Unreviewed contact recovery evidence')
    require(re.fullmatch(r'[0-9a-f]{64}', approval_sha) is not None
            and approval_sha != target['readiness_v1_sha256'], 'Separate recovery approval required')
    return digest_json({'target': target, 'recovery_run': run_id, 'attempt': 1,
                        'control_sha': control_sha, 'approval_sha256': approval_sha})


def validate_recovery(record, rows, completed=True):
    target = LEGACY_TARGET if record['id'] == LEGACY_RECORD_ID else TARGET
    require(record['creator']['login'] == 'github-actions[bot]'
            and record['environment'] == ENVIRONMENT and record['task'] == RECOVERY_TASK
            and record['production_environment'] is True
            and record['transient_environment'] is False
            and record['sha'] == target['published_sha'], 'Invalid recovery record')
    p = record['payload']
    if isinstance(p, str):
        p = strict_json(p.encode())
    require(set(p) == {'schema', 'target', 'recovery_run', 'recovery_attempt', 'control_sha',
                       'approval_sha256', 'approval_binding', 'verified_at', 'snapshot_sha256'}
            and p['schema'] == RECOVERY_TASK and digest_json(p['target']) == digest_json(target)
            and type(p['recovery_attempt']) is int and p['recovery_attempt'] == 1, 'Recovery target/schema mismatch')
    expected_snapshot = {'cf_id': target['cf_id'], 'published_sha': target['published_sha'],
                         'git_production_auto': False, 'git_preview_auto': 'none',
                         'origin_sha256': target['origin_sha256'], 'functions': False}
    require(type(p['verified_at']) is int and 0 < p['verified_at'] <= time.time()
            and p['snapshot_sha256'] == digest_json(expected_snapshot),
            'Missing current-state attestation')
    require(p['approval_binding'] == recovery_binding(p['recovery_run'], p['control_sha'],
                                                     p['approval_sha256'], target), 'Recovery approval mismatch')
    releases = [r for r in rows if r['task'] == TASK]
    require(bool(releases) and releases[0]['id'] == target['original_intent']
            and rows[0]['id'] == record['id'] and record['id'] > target['original_intent'],
            'Newer/unrelated unresolved intent; no fallback')
    original_intent(rows, target)
    recovery_run(p['recovery_run'], p['control_sha'], completed=completed,
                 approval_sha=p['approval_sha256'], target=target)
    owner_approval(p['recovery_run'])
    if completed:
        jobs = complete_list(f"/actions/runs/{p['recovery_run']}/attempts/1/jobs", 'jobs')
        require(len(jobs) == 5 and {j['name'] for j in jobs} == RECOVERY_JOBS
                and all(j['run_id'] == p['recovery_run'] and j['run_attempt'] == 1
                        and j['status'] == 'completed' and j['conclusion'] == 'success' for j in jobs),
                'Recovery verification/record/audit did not all succeed')
    statuses = complete_list(f"/deployments/{record['id']}/statuses")
    require(len(statuses) == 1, 'Missing/ambiguous recovery status')
    s = statuses[0]
    require(s['state'] == 'success' and s['creator']['login'] == 'github-actions[bot]'
            and s['description'] == 'reconcile:' + digest_json(p)
            and s['log_url'] == f"https://github.com/{REPO}/actions/runs/{p['recovery_run']}"
            and s['environment_url'] == f"https://{target['cf_id'][:8]}.loveca-card-list.pages.dev",
            'Recovery status/provenance mismatch')
    return {'id': target['cf_id'], 'sha': target['published_sha']}


def expected_canonical():
    try:
        rows = entries()
        if not rows or rows[0]['task'] == TASK:
            # Existing normal provenance and completed/success gate remain intact.
            return normal_expected_canonical(rows)
        return validate_recovery(rows[0], rows)
    except Exception:
        # Preview's legacy boundary prints str(error); never pass raw values or
        # filesystem/transport exception text through this new reader path.
        raise RuntimeError('Ledger resolution STOP; sensitive details suppressed') from None
