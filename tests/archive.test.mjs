// Run the actual CLI in isolated homes. Simulate process death without a production failpoint.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../skills/agent-review-relay/scripts/review-archive.mts', import.meta.url));
const launcher = fileURLToPath(new URL('../skills/agent-review-relay/scripts/cross-review.mts', import.meta.url));
const obj = (p) => JSON.parse(readFileSync(p, 'utf8'));
const bytes = (p) => readFileSync(p);
const pass = {
  phase: 'impl', round: 1, attempt: 1, reviewer: 'gemini', target: 'non-git', delivery_status: 'delivered',
  preservation: 'verbatim', coverage: 'complete', verdict: 'pass', findings_counts: { P1: 0 },
};

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'archive-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'sample project');
  mkdirSync(cwd);
  const env = {
    HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const root = join(realpathSync(home), '.agents', 'reviews');
  const source = join(home, 'report.md');
  writeFileSync(source, '  private fixture 原文\n\n', { mode: 0o600 });
  const options = { cwd, env, encoding: 'utf8', timeout: 15000 };
  function run(command, id, data, error, extra = {}) {
    const r = spawnSync(process.execPath, ['--experimental-strip-types', cli, command, id], {
      ...options, input: data && JSON.stringify(data), ...extra,
    });
    assert.equal(r.status, error ? 1 : 0, command + ': ' + r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /private fixture/);
    const result = JSON.parse(r.stdout);
    if (error) assert.equal(result.error, error);
    return result;
  }
  function start() {
    const { review_id: id, summary_id: sid } = run('init', 'sample');
    const dir = join(root, 'sampleproject');
    const ev = join(dir, 'evidence', id);
    const main = join(dir, id + '.md');
    const summary = join(dir, 'summaries', sid + '.json');
    const state = join(ev, 'state.json');
    const record = (a = {}, error) => run('record', id, { ...pass, source, ...a }, error);
    const publish = (fingerprint, fields = {}, error) => run('publish', id, {
      fingerprint, task: 'private fixture', body: 'private fixture\n已核对', author: 'codex',
      final_target: 'non-git', required_targets: { impl: 'non-git' },
      final_verdict: 'pass', final_coverage: 'complete', ...fields,
    }, error);
    return { id, sid, dir, ev, main, summary, state, record, publish };
  }
  return { home, root, env, cwd, source, options, run, start };
}

test('旧摘要只读兼容，歧义、未知键和跨目录 ID 拒收，pending 不返回成功', (t) => {
  const { start, run, options } = fixture(t);
  const { sid, summary, record, publish, id } = start();
  publish(record().fingerprint);
  const old = obj(summary);
  old.task_category = 'review';
  old.project_tag = 'example-workspace';
  old.final_verdict = 'fixed_and_approved';
  delete old.rounds[0].attempt;
  old.rounds[0].findings_counts = { high: 1, medium: 0, low: 0 };
  writeFileSync(summary, JSON.stringify(old));
  const before = bytes(summary);
  assert.deepEqual(run('verify-summary', sid), { status: 'legacy' });
  assert.deepEqual(bytes(summary), before);
  old.task_category = 'workflow_archive_policy';
  writeFileSync(summary, JSON.stringify(old));
  assert.deepEqual(run('verify-summary', sid), { status: 'legacy' });
  old.rounds.push(old.rounds[0]);
  writeFileSync(summary, JSON.stringify(old));
  run('verify-summary', sid, null, 'ambiguous_legacy_attempt');
  old.rounds.pop();
  old.rounds[0].session = 'private fixture';
  writeFileSync(summary, JSON.stringify(old));
  run('verify-summary', sid, null, 'unknown_field');
  run('verify', '../' + id, null, 'invalid_identifier');
  writeFileSync(summary, JSON.stringify({ summary_id: sid, archive_status: { external: 'pending' } }));
  const r = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'verify-summary', sid], options);
  assert.equal(r.status, 2);
  assert.deepEqual(JSON.parse(r.stdout), { status: 'pending' });
});

test('只读摘要校验拒绝总裁定与末轮冲突、轮次跳号', (t) => {
  const { start, run } = fixture(t);
  const { sid, summary, record, publish } = start();
  publish(record().fingerprint);
  const data = obj(summary);
  data.rounds[0].verdict = 'needs_changes';
  writeFileSync(summary, JSON.stringify(data));
  run('verify-summary', sid, null, 'unreviewed_target');
  data.rounds[0].verdict = 'pass';
  data.rounds[0].round = 2;
  writeFileSync(summary, JSON.stringify(data));
  run('verify-summary', sid, null, 'round_sequence');
});

test('真实发布、只读核验、原文哈希、独立摘要及重复录制', (t) => {
  const { start, root, run, source, home, cwd } = fixture(t);
  run('verify', '2026-01-01-test-1234', null, 'unsafe_directory');
  assert.ok(!existsSync(root));
  run('init', '../escape', null, 'invalid_identifier');
  const { id, sid, dir, ev, summary, state, main, record, publish } = start();
  const first = record({ session: 'private fixture', reported_model: 'private fixture' });
  run('verify', id, null, 'unpublished');
  publish('0'.repeat(64), {}, 'stale_snapshot');
  publish(first.fingerprint, { in_repo: 'archived', in_repo_record: '../record' }, 'invalid_repository_record');
  publish(first.fingerprint, { final_coverage: 'limited' }, 'incomplete_review');
  const result = publish(first.fingerprint, { in_repo: 'pending' });
  const [row] = obj(state).attempts;
  assert.equal(row.bytes, bytes(source).length);
  assert.deepEqual(bytes(join(dir, row.evidence)), bytes(source));
  assert.match(readFileSync(main, 'utf8'), /private fixture/);
  assert.equal(obj(summary).archive_status.in_repo, 'pending');
  assert.equal(obj(summary).rounds[0].attempt, 1);
  const safe = readFileSync(summary, 'utf8');
  for (const forbidden of [id, 'private fixture', row.sha256, 'session', 'source', home, cwd, 'sampleproject']) {
    assert.ok(!safe.includes(forbidden));
  }
  const paths = [root, dir, ev, state, main, summary, join(dir, row.evidence)];
  const changed = () => paths.map((p) => lstatSync(p).mtimeMs);
  assert.deepEqual(paths.map((p) => lstatSync(p).mode & 0o777), [448, 448, 448, 384, 384, 384, 384]);
  const earlier = changed();
  assert.deepEqual(run('verify', id), result);
  assert.equal(run('verify-summary', sid).status, 'archived');
  assert.deepEqual(changed(), earlier);
  const inode = lstatSync(summary).ino;
  assert.equal(record({ session: 'private fixture', reported_model: 'private fixture' }).status, 'archived');
  assert.deepEqual(run('recover', id), result);
  assert.equal(lstatSync(summary).ino, inode);
  record({ session: 'changed' }, 'attempt_conflict');
  writeFileSync(join(dir, row.evidence), 'tampered');
  run('verify', id, null, 'evidence_mismatch');
  run('recover', id, null, 'evidence_mismatch');
  assert.deepEqual(obj(summary), { summary_id: sid, archive_status: { external: 'pending' } });
});

test('拒绝、失败和异常保留各自尝试，补核后方能通过，拒绝忽略必要阶段', (t) => {
  const { start, options, run } = fixture(t);
  const { id, ev, state, summary, record, publish } = start();
  const r = spawnSync(process.execPath, ['--experimental-strip-types', launcher, 'blocked',
    '--target', 'fixture', '--reason', 'offline test'], options);
  assert.equal(r.status, 2);
  const blocked = JSON.parse(r.stdout);
  assert.ok(!('report' in blocked) && !('session' in blocked));
  publish(record().fingerprint);
  const failed = {
    phase: 'final', round: 2, delivery_status: 'review_' + blocked.status, source: undefined,
    verdict: null, coverage: 'failed', findings_counts: null, preservation: null,
  };
  const one = record(failed);
  assert.equal(obj(summary).archive_status.external, 'pending');
  const targets = { required_targets: { impl: 'non-git', final: 'non-git' } };
  publish(one.fingerprint, targets, 'unreviewed_target');
  const anomaly = record({ ...failed, attempt: 2, delivery_status: 'unexpected_git_state' });
  publish(anomaly.fingerprint, {}, 'git_anomaly_pending');
  const stillPending = record({ ...failed, attempt: 3, delivery_status: 'delivery_failed' });
  publish(stillPending.fingerprint, { final_verdict: null }, 'git_anomaly_pending');
  const repaired = record({ phase: 'final', round: 2, attempt: 4, findings_counts: { P1: 1 } });
  const [impl, missing, git, bad] = obj(state).attempts;
  assert.equal(impl.preservation, 'verbatim');
  assert.equal(missing.missing_reason, 'no_report');
  assert.equal(git.missing_reason, 'git_anomaly');
  assert.equal(bad.missing_reason, 'no_report');
  for (const row of [missing, git, bad]) {
    for (const k of ['verdict', 'evidence', 'bytes', 'sha256', 'preservation', 'findings_counts', 'session']) {
      assert.equal(row[k], null);
    }
  }
  assert.equal(readdirSync(ev).filter((n) => n.endsWith('.md')).length, 2);
  publish(repaired.fingerprint, {}, 'incomplete_review');
  publish(repaired.fingerprint, targets);
  assert.equal(run('verify', id).status, 'archived');
  assert.equal(obj(summary).rounds.length, 5);
});

test('敏感扣留不读源文件，脱敏件和聊天副本要求说明，拒绝覆盖旧证据', (t) => {
  const { start, source } = fixture(t);
  const { state, record, publish, ev } = start();
  record({ preservation: 'withheld', source: '/nonexistent' }, 'report_source_mismatch');
  record({ preservation: 'withheld', source: undefined, note: 'private fixture' });
  assert.equal(obj(state).attempts[0].bytes, 'not_applicable');
  record({ preservation: 'redacted', attempt: 2 }, 'invalid_text');
  record({ preservation: 'redacted', attempt: 2, note: 'removed details', findings_counts: { P1: 1 } });
  const first = bytes(join(ev, 'impl-r1-a2-gemini.md'));
  writeFileSync(source, 'edited copy');
  const chat = { preservation: 'chat_copy_unverified', attempt: 3, note: 'from previous chat' };
  record(chat, 'unverified_chat_copy_pass');
  const last = record({ ...chat, verdict: null });
  record({ attempt: 2, preservation: 'redacted', note: 'removed details' }, 'attempt_conflict');
  assert.deepEqual(bytes(join(ev, 'impl-r1-a2-gemini.md')), first);
  publish(last.fingerprint, {}, 'unreviewed_target');
  record({ phase: 'final', round: 2 }, 'implementation_not_approved');
  publish(record({ attempt: 4 }).fingerprint);
});

test('实施未通过时拒绝进入同批终审，保留下一轮实施和后续终审机会', (t) => {
  const { start, run } = fixture(t);
  for (const [impl, final] of [['impl', 'final'], ['batch2', 'batch2-final']]) {
    const { id, state, ev, record, publish } = start();
    record({ phase: impl, verdict: 'needs_changes' });
    const before = bytes(state);
    record({ phase: final, round: 2 }, 'implementation_not_approved');
    assert.deepEqual(bytes(state), before);
    assert.ok(!existsSync(join(ev, final + '-r2-a1-gemini.md')));
    record({ phase: impl, round: 2 });
    record({ phase: final, round: 3, verdict: 'needs_changes' });
    const done = record({ phase: final, round: 4 });
    publish(done.fingerprint, { required_targets: { [impl]: 'non-git', [final]: 'non-git' } });
    assert.equal(run('verify', id).status, 'archived');
  }
});

test('各批独占终审，扩批不能复用轮次或混用编号，累计上限保持不变', (t) => {
  const { start } = fixture(t);
  const { ev, record, publish } = start();
  record();
  record({ phase: 'batch1' }, 'batch_alias');
  record({ phase: 'batch01' }, 'invalid_identifier');
  record({ phase: 'final' }, 'attempt_sequence');
  record({ phase: 'final', round: 3 }, 'round_sequence');
  record({ phase: 'batch2' });
  record({ phase: 'final', round: 2 });
  record({ phase: 'batch2-final', round: 2 });
  for (const p of ['final', 'batch2-final']) assert.ok(existsSync(join(ev, p + '-r2-a1-gemini.md')));
  record({ round: 3 }, 'phase_sequence');
  for (const round of [3, 4, 5]) record({ phase: 'final', round });
  record({ phase: 'final', round: 6 }, 'round_limit');
  const merged = record({ phase: 'combined-final' });
  const required_targets = Object.fromEntries(['impl', 'final', 'batch2', 'batch2-final', 'combined-final']
    .map((p) => [p, 'non-git']));
  publish(merged.fingerprint, { required_targets });
  const later = record({ phase: 'batch2-final', round: 3 });
  publish(later.fingerprint, { required_targets }, 'stale_combined_review');
});

test('Git 同名异仓、工作树、目标哈希和交错批次的最终覆盖', (t) => {
  const { home, cwd, env, root, run, start, source } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '-qm', 'first', '--allow-empty');
  const a = git('rev-parse', 'HEAD');
  git('commit', '-qm', 'second', '--allow-empty');
  const b = git('rev-parse', 'HEAD');
  const { dir, record, publish, state } = start();
  const linked = join(home, 'linked');
  git('worktree', 'add', '-q', '--detach', linked);
  const second = run('init', 'worktree', null, null, { cwd: linked });
  assert.ok(existsSync(join(dir, 'evidence', second.review_id)));
  const other = join(home, 'other', basename(cwd));
  mkdirSync(other, { recursive: true });
  git('init', '-q', other);
  run('init', 'same-name', null, null, { cwd: other });
  assert.equal(readdirSync(root).length, 2);
  mkdirSync(join(cwd, 'subdir'));
  run('init', 'inner', null, 'run_from_worktree_root', { cwd: join(cwd, 'subdir') });
  record({ target: 'HEAD' }, 'invalid_identifier');
  record({ target: a, coverage: 'limited' }, 'incomplete_pass');
  record({ target: a, phase: 'proposal', proposal_source: source, verdict: 'needs_user_decision',
    disposition: 'User approved this version' });
  const proposal = obj(state).attempts[0];
  assert.equal(proposal.proposal_sha256, proposal.sha256);
  assert.deepEqual(bytes(join(dir, proposal.proposal_ref)), bytes(source));
  record({ target: a, phase: 'batch2' });
  const result = record({ target: b, phase: 'batch1' });
  const required_targets = { proposal: a, batch2: a, batch1: b };
  publish(result.fingerprint, { required_targets, final_target: a }, 'stale_final_target');
  publish(result.fingerprint, { required_targets: { ...required_targets, batch2: b }, final_target: b }, 'unreviewed_target');
  publish(result.fingerprint, { required_targets, final_target: b });
  const last = record({ phase: 'batch1-final', round: 2, target: b });
  publish(last.fingerprint, { required_targets: { ...required_targets, 'batch1-final': b }, final_target: a },
    'stale_final_target');
});

test('不跟随软链，不自动修权限，失效失败时保留原快照与主记录', (t) => {
  const { start, run, root, home, env, source } = fixture(t);
  const { id, sid, state, main, summary, record, publish } = start();
  run('init', 'bad', null, 'workspace_overlaps_archive', { cwd: home });
  run('init', 'bad', null, 'workspace_overlaps_archive', { cwd: root });
  run('init', 'bad', null, 'git_environment_override', { env: { ...env, GIT_DIR: home } });
  const alias = join(home, 'link');
  symlinkSync(source, alias);
  record({ source: alias }, 'unsafe_or_missing_file');
  record({ source: home }, 'unsafe_or_missing_file');
  record({ findings_counts: { P1: -1 } }, 'invalid_integer');
  record({ extra: 'private fixture' }, 'unknown_field');
  publish(record().fingerprint);
  const oldState = bytes(state), oldMain = bytes(main);
  chmodSync(summary, 0o644);
  record({ attempt: 2 }, 'unsafe_or_missing_file');
  assert.equal(lstatSync(summary).mode & 0o777, 0o644);
  renameSync(summary, summary + '.original');
  symlinkSync(source, summary);
  record({ attempt: 2 }, 'unsafe_or_missing_file');
  assert.deepEqual(bytes(state), oldState);
  assert.deepEqual(bytes(main), oldMain);
  run('verify-summary', sid, null, 'unsafe_or_missing_file');
  chmodSync(root, 0o755);
  run('recover', id, null, 'unsafe_directory');
  chmodSync(root, 0o700);
  renameSync(root, root + '-renamed');
  symlinkSync(root + '-renamed', root);
  run('verify', id, null, 'unsafe_directory');
});

test('同任务并发写入独占，冲突不覆盖且锁仅限本任务', async (t) => {
  const { start, source, options } = fixture(t);
  const { id, ev, state } = start();
  const children = ['one', 'two'].map(async (session) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', cli, 'record', id], options);
    let output = '';
    child.stdout.on('data', (s) => { output += s; });
    child.stdin.end(JSON.stringify({ ...pass, source, session }));
    const [code] = await once(child, 'close');
    return { session, code, result: JSON.parse(output) };
  });
  const results = await Promise.all(children);
  assert.deepEqual(results.map((r) => r.code).sort(), [0, 1]);
  assert.ok(['locked', 'attempt_conflict'].includes(results.find((r) => r.code === 1).result.error));
  assert.deepEqual(obj(state).attempts.map((a) => a.session), [results.find((r) => !r.code).session]);
  assert.ok(!existsSync(join(ev, '.write.lock')));
});

test('身份异常不串档，未认领的尝试、保留项冲突和未知状态拒绝发布', (t) => {
  const f = fixture(t);
  const r = f.start();
  const unbound = join(f.root, 'incomplete');
  mkdirSync(unbound, { mode: 0o700 });
  const other = join(f.home, 'unregistered');
  mkdirSync(other);
  f.run('init', 'new', null, 'project_missing_or_identity_uncertain', { cwd: other });
  rmSync(unbound, { recursive: true, force: true });
  const siblingLink = join(f.root, 'linked-sibling');
  symlinkSync(other, siblingLink);
  f.run('init', 'new', null, 'project_missing_or_identity_uncertain', { cwd: other });
  const saved = r.record();
  r.publish(saved.fingerprint);
  const stray = join(r.ev, 'impl-r2-a1-codex.meta.json');
  writeFileSync(stray, '{}', { mode: 0o600 });
  f.run('recover', r.id, null, 'unexpected_task_file');
  assert.equal(obj(r.summary).archive_status.external, 'pending');
  unlinkSync(stray);
  f.run('recover', r.id);
  const claim = join(r.dir, 'summaries', '.' + r.sid + '.reserved');
  writeFileSync(claim, '{}');
  f.run('verify', r.id, null, 'wrong_reservation');
  r.record({ attempt: 2 }, 'wrong_reservation');
});

test('方案无拍板依据、未核实、方案文件换版和重复编号均不能冒充已审', (t) => {
  const { start, source } = fixture(t);
  const { record, publish } = start();
  const proposal = { phase: 'proposal', proposal_source: source, verdict: 'needs_user_decision' };
  const first = record(proposal);
  publish(first.fingerprint, { required_targets: { proposal: 'non-git' } }, 'unreviewed_target');
  record({ ...proposal, proposal_sha256: '0'.repeat(64) }, 'proposal_digest_mismatch');
  record({ ...proposal, attempt: 3 }, 'attempt_sequence');
  writeFileSync(source, 'revised');
  record({ ...proposal, attempt: 2 }, 'changed_attempt_target');
  const second = record();
  publish(second.fingerprint, { required_targets: { proposal: 'non-git', impl: 'non-git' } }, 'unreviewed_target');
});

// Stop immediately after a specific rename or after the first evidence file is published.
function crash(f, review, command, input, suffix) {
  const hook = join(f.home, 'interrupt.cjs');
  writeFileSync(hook, [
    "const fs = require('node:fs')",
    "const stop = (p) => { if (p.endsWith(process.env.TEST_SUFFIX)) process.exit(86) }",
    "const rename = fs.renameSync, unlink = fs.unlinkSync, link = fs.linkSync, pending = new Map()",
    "fs.renameSync = (a,b) => { rename(a,b); stop(b) }",
    "fs.linkSync = (a,b) => { link(a,b); pending.set(a,b) }",
    "fs.unlinkSync = (a) => { unlink(a); if (pending.has(a)) stop(pending.get(a)) }",
    "require('node:module').syncBuiltinESMExports()",
  ].join('\n'));
  const r = spawnSync(process.execPath, ['--require', hook, '--experimental-strip-types', cli, command, review.id],
    { ...f.options, env: { ...f.env, TEST_SUFFIX: suffix }, input: JSON.stringify(input) });
  assert.equal(r.status, 86, r.stdout + r.stderr);
  const lock = join(review.ev, '.write.lock');
  assert.equal(f.run('verify', review.id, null, 'locked').holder_pid, r.pid);
  assert.equal(obj(lock).pid, r.pid);
  unlinkSync(lock); // the fixture owns this lock and the child has exited
}

test('录入中断在占位后、状态替换后或正文写入后，均不暴露旧通过且可恢复', (t) => {
  const f = fixture(t);
  const retry = { ...pass, attempt: 2, source: f.source, verdict: 'needs_changes' };
  for (const stop of ['summary', 'state.json', 'impl-r1-a2-gemini.md']) {
    const r = f.start();
    r.publish(r.record().fingerprint);
    crash(f, r, 'record', retry, stop === 'summary' ? basename(r.summary) : stop);
    assert.deepEqual(obj(r.summary), { summary_id: r.sid, archive_status: { external: 'pending' } });
    const pending = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'verify-summary', r.sid], f.options);
    assert.equal(pending.status, 2);
    assert.deepEqual(JSON.parse(pending.stdout), { status: 'pending' });
    if (stop === 'summary') r.record(retry, 'recover_first');
    f.run('recover', r.id, null, 'replay_record_required');
    assert.equal(obj(r.summary).archive_status.external, 'pending');
    assert.equal(obj(r.state).attempts[1].verdict, 'needs_changes');
    assert.equal(obj(r.state).publication, null);
    r.record({ ...retry, session: 'different' }, 'attempt_conflict');
    const repaired = r.record(retry);
    assert.ok(existsSync(join(r.ev, 'impl-r1-a2-gemini.meta.json')));
    assert.equal(repaired.attempts, 2);
    assert.equal(f.run('recover', r.id).status, 'unpublished');
    assert.equal(obj(r.summary).archive_status.external, 'pending');
    r.publish(repaired.fingerprint, {}, 'unreviewed_target');
    r.publish(repaired.fingerprint, { final_verdict: 'needs_changes' });
    assert.equal(obj(r.summary).final_verdict, 'needs_changes');
  }
});

test('预写版本中断后拒绝串版、损坏和歧义，原主记录和旧快照保持不变', (t) => {
  const f = fixture(t);
  const r = f.start();
  const { fingerprint } = r.publish(r.record().fingerprint);
  const oldState = bytes(r.state), oldMain = bytes(r.main);
  const intent = { ...obj(r.state).publication, fingerprint, final_verdict: 'needs_changes' };
  crash(f, r, 'publish', intent, basename(r.summary));
  const staged = join(r.ev, readdirSync(r.ev).find((name) => name.startsWith('.next.')));
  const saved = bytes(staged);
  f.run('verify', r.id, null, 'recover_required');
  r.publish(fingerprint, {}, 'recover_first');
  const duplicate = staged + '-copy';
  writeFileSync(duplicate, saved, { mode: 0o600 });
  f.run('recover', r.id, null, 'invalid_prepared_state');
  unlinkSync(duplicate);
  writeFileSync(staged, oldState);
  f.run('recover', r.id, null, 'invalid_prepared_state');
  writeFileSync(staged, Buffer.concat([saved, Buffer.from(' ')]));
  f.run('recover', r.id, null, 'invalid_prepared_state');
  assert.deepEqual(bytes(r.main), oldMain);
  assert.deepEqual(bytes(r.state), oldState);
  assert.equal(obj(r.summary).archive_status.external, 'pending');
  writeFileSync(staged, saved);
  assert.equal(f.run('recover', r.id).status, 'archived');
  assert.ok(!existsSync(staged));
  assert.equal(obj(r.summary).final_verdict, 'needs_changes');
  assert.equal(f.run('recover', r.id).status, 'archived');
});

test('占位后、状态替换后、主记录后分别中断，恢复不复活旧通过，拒绝跨版本更新', (t) => {
  const f = fixture(t);
  for (const stop of ['summary', 'state', 'main']) {
    const r = f.start();
    const { fingerprint } = r.publish(r.record().fingerprint);
    const intent = {
      fingerprint, task: 'review', body: 'changed verdict', author: 'codex', final_verdict: 'needs_changes',
      final_coverage: 'complete', final_target: 'non-git', required_targets: { impl: 'non-git' },
    };
    crash(f, r, 'publish', intent, basename(r[stop]));
    assert.deepEqual(obj(r.summary), { summary_id: r.sid, archive_status: { external: 'pending' } });
    const pending = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'verify-summary', r.sid], f.options);
    assert.equal(pending.status, 2);
    assert.deepEqual(JSON.parse(pending.stdout), { status: 'pending' });
    assert.equal(readFileSync(r.main, 'utf8').includes('changed verdict'), stop === 'main');
    r.record({ attempt: 2 }, 'recover_first');
    assert.equal(f.run('recover', r.id).status, 'archived');
    assert.equal(obj(r.summary).final_verdict, 'needs_changes');
    assert.equal(f.run('verify', r.id).status, 'archived');
    r.publish(fingerprint, {}, 'stale_snapshot');
  }
});

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function makeV1Receipt({
  slug = 'topic_plan',
  reqId = 'rcpt_1',
  inReplyTo = 'req_r1_a1b2c3',
  from = 'dot',
  to = 'antigravity',
  mode = 'new',
  replyPolicy = 'no-reply',
  verdictLine = 'review_verdict: approved',
  body = '1. Must-Fix Issues\nNone.',
} = {}) {
  const tail = verdictLine ? `${verdictLine}\n\n${body}\n` : `${body}\n`;
  return (
    `protocol: agent-dispatch/v1\nkind: receipt\ntask_slug: ${slug}\nrequest_id: ${reqId}\n` +
    `in_reply_to: ${inReplyTo}\nfrom: ${from}\nto: ${to}\nmode: ${mode}\nreply_policy: ${replyPolicy}\n\n${tail}`
  );
}

function installStubHelper(home, rootKind = 'agents') {
  const base = rootKind === 'agents'
    ? join(home, '.agents', 'skills', 'agent-dispatch')
    : join(home, '.gemini', 'config', 'skills', 'agent-dispatch');
  const scriptsDir = join(base, 'scripts');
  mkdirSync(scriptsDir, { recursive: true, mode: 0o700 });
  const scriptPath = join(scriptsDir, 'dispatch_tool.py');
  // Controlled test stub: validates inputs and reads a synthetic proof map from ledger JSON.
  const stub = [
    'import hashlib, json, sys',
    'args = sys.argv[1:]',
    'assert args[0] == "accepted-receipt"',
    'opts = {args[i]: args[i+1] for i in range(1, len(args), 2)}',
    'spec = json.loads(open(opts["--ledger"], encoding="utf-8").read())',
    'if spec.get("exit_code") is not None:',
    '    if "raw_stdout" in spec: sys.stdout.write(spec["raw_stdout"])',
    '    else: sys.stdout.write(json.dumps(spec.get("payload", {"ok": False})))',
    '    sys.exit(spec["exit_code"])',
    'body = open(opts["--body-file"], "rb").read()',
    'body_sha = hashlib.sha256(body).hexdigest()',
    'vr_sha = hashlib.sha256(open(opts["--verify-receipt-json"], "rb").read()).hexdigest()',
    'out = dict(spec)',
    'out.setdefault("ok", True)',
    'out.setdefault("proof_schema_version", "accepted-receipt-v1")',
    'out.setdefault("task_slug", opts["--expected-task-slug"])',
    'out.setdefault("request_id", opts["--expected-request-id"])',
    'out.setdefault("reviewer", opts["--expected-reviewer"])',
    'out.setdefault("transport_round", 1)',
    'out.setdefault("local_agent_id", "antigravity")',
    'out.setdefault("sent_message_id", "sent_001")',
    'out.setdefault("sent_body_sha256", "1" * 64)',
    'out.setdefault("accepted_message_id", "msg_001")',
    'out.setdefault("accepted_body_sha256", body_sha)',
    'out.setdefault("verify_receipt_sha256", vr_sha)',
    'out.setdefault("review_verdict", "approved")',
    'out.setdefault("source_trust", "correlated_only")',
    'out.setdefault("transport_auth_passed", True)',
    'sys.stdout.write(json.dumps(out) + "\\n")',
  ].join('\n');
  writeFileSync(scriptPath, stub, { mode: 0o600 });
  return { base, scriptsDir, scriptPath };
}

function makeLedgerProofFiles(home, name, spec, vrObj = { ok: true }) {
  const ledger = join(home, `${name}_ledger.json`);
  const vr = join(home, `${name}_vr.json`);
  writeFileSync(ledger, JSON.stringify(spec), { mode: 0o600 });
  writeFileSync(vr, JSON.stringify(vrObj), { mode: 0o600 });
  return { ledger, verify_receipt_json: vr };
}

test('支持 dot/grok 外部角色、跨通道混用、失败与受限同轮尝试及 C1->C2 混合归档，拒绝未知角色与无证据外审', (t) => {
  const { home, cwd, env, run, start, source } = fixture(t);
  installStubHelper(home, 'agents');
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '-qm', 'c1', '--allow-empty');
  const c1 = git('rev-parse', 'HEAD');
  git('commit', '-qm', 'c2', '--allow-empty');
  const c2 = git('rev-parse', 'HEAD');

  const { id, sid, summary, record, publish } = start();
  const propSha = sha256(bytes(source));
  // 拒绝未知 reviewer
  record({ target: c1, reviewer: 'unknown_bot' }, 'invalid_choice');
  // 保留无证据负例：外部角色 delivered 缺少 dispatch_proof 必须拒收
  record({
    phase: 'proposal', round: 1, attempt: 1, reviewer: 'dot', target: c1,
    session: 'topic_plan:msg_001', proposal_source: source, verdict: 'pass', coverage: 'complete', findings_counts: {},
  }, 'missing_dispatch_proof');

  // Plan 阶段由 dot 复审通过，提供受控 ledger 证明
  const planFiles = makeLedgerProofFiles(home, 'plan', {
    accepted_message_id: 'msg_001',
    review_verdict: 'approved',
    review_binding: {
      review_id: id, phase: 'proposal', round: 1, target: c1, proposal_sha256: propSha, required_reviewers: ['dot'],
    },
  });
  record({
    phase: 'proposal', round: 1, attempt: 1, reviewer: 'dot', target: c1,
    session: 'topic_plan:msg_001', reported_model: 'Example Reviewer', reported_effort: 'xhigh',
    proposal_source: source, verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: {
      mode: 'ledger', ...planFiles, task_slug: 'topic_plan', request_id: 'plan_r1_111111', trusted_session_confirmed: true,
    },
  });

  // Impl R1 A1：dot 投递失败（无报告、verdict=null，不要求 dispatch_proof）
  record({
    phase: 'impl', round: 1, attempt: 1, reviewer: 'dot', target: c1,
    delivery_status: 'delivery_failed', source: undefined,
    verdict: null, coverage: 'failed', preservation: null, findings_counts: null,
  });

  // Impl R1 A2：dot 复审 C1 发现缺陷并提 C2，且标记受限覆盖
  const implFiles = makeLedgerProofFiles(home, 'impl', {
    accepted_message_id: 'msg_002',
    review_verdict: 'changes_requested',
    review_binding: {
      review_id: id, phase: 'impl', round: 1, target: c1, proposal_sha256: 'none', required_reviewers: ['dot'],
    },
  });
  record({
    phase: 'impl', round: 1, attempt: 2, reviewer: 'dot', target: c1,
    session: 'topic_impl:msg_002', reported_model: 'Example Reviewer', reported_effort: 'xhigh',
    verdict: 'needs_changes', coverage: 'limited', findings_counts: { P1: 1 },
    dispatch_proof: {
      mode: 'ledger', ...implFiles, task_slug: 'topic_impl', request_id: 'impl_r1_222222',
    },
  });

  // Impl R2 A1：单人接力由 gemini 反向复核 C2，缺少交接处置时阻断
  record({
    phase: 'impl', round: 2, attempt: 1, reviewer: 'gemini', target: c2,
    session: 'local-reverse-review', verdict: 'pass', coverage: 'complete', findings_counts: {},
  }, 'reviewer_group_reduced');

  record({
    phase: 'impl', round: 2, attempt: 1, reviewer: 'gemini', target: c2,
    session: 'local-reverse-review', verdict: 'pass', coverage: 'complete', findings_counts: {},
    group_change: {
      kind: 'relay_handoff',
      previous_target: c1,
      new_target: c2,
      prior_issues: 'Dot R1 flagged P1 defect in c1',
      dispositions: { dot: 'Verified fix in c2 during reverse review' },
    },
  });

  // Final R3 A1：跨通道由 grok 执行独立单批终审通过
  const finalFiles = makeLedgerProofFiles(home, 'final', {
    accepted_message_id: 'msg_003',
    review_verdict: 'approved',
    review_binding: {
      review_id: id, phase: 'final', round: 3, target: c2, proposal_sha256: 'none', required_reviewers: ['grok'],
    },
  });
  const done = record({
    phase: 'final', round: 3, attempt: 1, reviewer: 'grok', target: c2,
    session: 'topic_impl_final:msg_003', verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: {
      mode: 'ledger', ...finalFiles, task_slug: 'topic_impl_final', request_id: 'fin_r3_333333', trusted_session_confirmed: true,
    },
  });

  // 拒绝未知 author
  publish(
    done.fingerprint,
    { author: 'unknown_bot', final_target: c2, required_targets: { proposal: c1, impl: c2, final: c2 } },
    'invalid_choice',
  );

  // 以 mixed 作者发布并核验摘要为新格式 archived 且零隐私泄露
  publish(done.fingerprint, {
    author: 'mixed',
    final_target: c2,
    required_targets: { proposal: c1, impl: c2, final: c2 },
    final_verdict: 'pass',
    final_coverage: 'complete',
  });
  assert.equal(run('verify', id).status, 'archived');
  assert.equal(run('verify-summary', sid).status, 'archived');
  const summaryText = readFileSync(summary, 'utf8');
  const parsed = JSON.parse(summaryText);
  assert.deepEqual(
    parsed.rounds.map((r) => [r.phase, r.round, r.attempt, r.reviewer, r.delivery_status, r.verdict, r.required_reviewers, r.group_change_disposed ?? false]),
    [
      ['proposal', 1, 1, 'dot', 'delivered', 'pass', ['dot'], false],
      ['impl', 1, 1, 'dot', 'delivery_failed', null, ['dot'], false],
      ['impl', 1, 2, 'dot', 'delivered', 'needs_changes', ['dot'], false],
      ['impl', 2, 1, 'gemini', 'delivered', 'pass', ['gemini'], true],
      ['final', 3, 1, 'grok', 'delivered', 'pass', ['grok'], false],
    ],
  );
  for (const leaked of ['topic_plan:msg_001', 'topic_impl:msg_002', 'topic_impl_final:msg_003', home, 'Dot R1 flagged']) {
    assert.ok(!summaryText.includes(leaked), `summary should not leak ${leaked}`);
  }
});

test('ledger 证据校验：双根定位、脚本防替换、绑定/裁定/锁争用拒绝与脱敏扣留隔离', (t) => {
  const { home, start, source } = fixture(t);
  const { id, ev, state, record } = start();
  const binding = {
    review_id: id, phase: 'impl', round: 1, target: 'non-git', proposal_sha256: 'none', required_reviewers: ['dot'],
  };
  const files = makeLedgerProofFiles(home, 'h', { accepted_message_id: 'm1', review_binding: binding });
  const baseAttempt = {
    phase: 'impl', round: 1, attempt: 1, reviewer: 'dot', target: 'non-git', session: 'demo_slug:m1',
    verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: { mode: 'ledger', ...files, task_slug: 'demo_slug', request_id: 'r1_111111', trusted_session_confirmed: true },
  };

  // 1. 工具缺失必须失败，不自动切手工
  record(baseAttempt, 'missing_dispatch_helper');

  // 2. 第二安装根 (~/.gemini/config/skills/agent-dispatch) 经技能软链可定位
  const realSkillDir = join(home, 'real_skill');
  mkdirSync(join(realSkillDir, 'scripts'), { recursive: true, mode: 0o700 });
  const helper = installStubHelper(home, 'gemini');
  // Replace second root with symlink to realSkillDir
  writeFileSync(join(realSkillDir, 'scripts', 'dispatch_tool.py'), readFileSync(helper.scriptPath), { mode: 0o600 });
  rmSync(helper.base, { recursive: true, force: true });
  symlinkSync(realSkillDir, helper.base);

  // 3. 错误版本、锁争用(3)、未确认可信会话、changes_requested 冒充 pass、聊天副本判 pass、错绑定均拒绝
  const badVer = makeLedgerProofFiles(home, 'bv', { proof_schema_version: 'v999', review_binding: binding });
  record({ ...baseAttempt, dispatch_proof: { ...baseAttempt.dispatch_proof, ...badVer } }, 'incompatible_proof_version');

  const busy = makeLedgerProofFiles(home, 'busy', { exit_code: 3, payload: { ok: false, error_code: 'ledger_busy' } });
  record({ ...baseAttempt, dispatch_proof: { ...baseAttempt.dispatch_proof, ...busy } }, 'ledger_busy');

  record({ ...baseAttempt, dispatch_proof: { ...baseAttempt.dispatch_proof, trusted_session_confirmed: false } }, 'trusted_session_confirmation_required');

  const crFiles = makeLedgerProofFiles(home, 'cr', { accepted_message_id: 'm1', review_verdict: 'changes_requested', review_binding: binding });
  record({ ...baseAttempt, dispatch_proof: { ...baseAttempt.dispatch_proof, ...crFiles } }, 'verdict_proof_mismatch');

  record({ ...baseAttempt, preservation: 'chat_copy_unverified', note: 'copied from chat' }, 'unverified_chat_copy_pass');

  const wrongTarget = makeLedgerProofFiles(home, 'wt', { accepted_message_id: 'm1', review_binding: { ...binding, round: 2 } });
  record({ ...baseAttempt, dispatch_proof: { ...baseAttempt.dispatch_proof, ...wrongTarget } }, 'binding_round_mismatch');

  const wrongDigest = makeLedgerProofFiles(home, 'wd', { accepted_message_id: 'm1', accepted_body_sha256: 'f'.repeat(64), review_binding: binding });
  record({ ...baseAttempt, dispatch_proof: { ...baseAttempt.dispatch_proof, ...wrongDigest } }, 'verbatim_digest_mismatch');

  // 4. 脚本被替换为软链或硬链或组可写时拒绝
  const realScript = join(realSkillDir, 'scripts', 'dispatch_tool.py');
  const altScript = join(home, 'alt_tool.py');
  writeFileSync(altScript, readFileSync(realScript), { mode: 0o600 });
  unlinkSync(realScript);
  symlinkSync(altScript, realScript);
  record(baseAttempt, 'untrusted_helper_path');
  unlinkSync(realScript);
  linkSync(altScript, realScript);
  record(baseAttempt, 'untrusted_helper_path');
  unlinkSync(realScript);
  writeFileSync(realScript, readFileSync(altScript), { mode: 0o600 });
  chmodSync(realScript, 0o664);
  record(baseAttempt, 'untrusted_helper_path');
  chmodSync(realScript, 0o600);

  // 5. 脱敏件：受信端验证原件，但绝不将原件写入归档，仅保存脱敏后的 source
  const sensitiveOrig = join(home, 'sensitive_orig.txt');
  writeFileSync(sensitiveOrig, 'TOP_SECRET_RAW_RECEIPT\n', { mode: 0o600 });
  record({
    ...baseAttempt, preservation: 'redacted', note: 'claimed redaction', source: sensitiveOrig,
    dispatch_proof: { ...baseAttempt.dispatch_proof, original_receipt_file: sensitiveOrig },
  }, 'unredacted_receipt');
  const redactedCopy = join(home, 'redacted.md');
  writeFileSync(redactedCopy, 'safe redacted summary\n', { mode: 0o600 });
  record({
    ...baseAttempt,
    preservation: 'redacted',
    note: 'removed sensitive token',
    source: redactedCopy,
    dispatch_proof: { ...baseAttempt.dispatch_proof, original_receipt_file: sensitiveOrig },
  });
  const stored = readFileSync(join(ev, 'impl-r1-a1-dot.md'), 'utf8');
  assert.equal(stored, 'safe redacted summary\n');
  assert.ok(!readFileSync(state, 'utf8').includes('sensitive_orig.txt'));
  assert.ok(!readFileSync(state, 'utf8').includes('TOP_SECRET_RAW_RECEIPT'));

  // 6. 无权提供原件核验 (unverified_non_pass)：允许 withheld 非通过记录，禁止 pass
  record({
    phase: 'impl', round: 1, attempt: 2, reviewer: 'dot', target: 'non-git', session: 'demo_slug',
    preservation: 'withheld', source: undefined, note: 'cannot expose raw', verdict: 'pass', coverage: 'complete',
    findings_counts: {}, dispatch_proof: { mode: 'unverified_non_pass', reason: 'no raw access' },
  }, 'unverified_external_pass');
  record({
    phase: 'impl', round: 1, attempt: 2, reviewer: 'dot', target: 'non-git', session: 'demo_slug',
    preservation: 'withheld', source: undefined, note: 'cannot expose raw', verdict: null, coverage: 'limited',
    findings_counts: {}, dispatch_proof: { mode: 'unverified_non_pass', reason: 'no raw access' },
  });
});

test('manual_attested 人工验真（无 Python 依赖）、坏信/五行合并拒绝与账本禁绕过', (t) => {
  const { home, start, run, options } = fixture(t);
  const { id, state, record, publish } = start();

  const goodReceipt = makeV1Receipt({ slug: 'legacy_slug', inReplyTo: 'leg_r1_111111', from: 'grok', verdictLine: 'review_verdict: approved' });
  const goodFile = join(home, 'grok_good.txt');
  writeFileSync(goodFile, goodReceipt, { mode: 0o600 });

  // 5-line merged Grok receipt MUST be rejected in manual_attested too (shared positive/negative rules)
  const mergedReceipt =
    'protocol: agent-dispatch/v1 kind: receipt\n' +
    'task_slug: legacy_slug request_id: g1 in_reply_to: leg_r1_111111 from: grok\n' +
    'to: antigravity\nmode: new\nreply_policy: no-reply\n';
  const mergedFile = join(home, 'grok_merged.txt');
  writeFileSync(mergedFile, mergedReceipt, { mode: 0o600 });

  const makeManualProof = (fileBytes, overrides = {}) => ({
    mode: 'manual_attested',
    review_id: id, phase: 'impl', round: 1, required_reviewers: ['grok'],
    reason: 'no_python_host',
    operator_confirmation: 'Operator verified Gmail raw headers and body in trusted session',
    task_slug: 'legacy_slug',
    request_id: 'leg_r1_111111',
    sent_message_id: 'sent_m1',
    sent_body_sha256: '2'.repeat(64),
    accepted_message_id: 'rcpt_m1',
    accepted_body_sha256: sha256(fileBytes),
    peer: 'grok',
    session: 'legacy_slug:rcpt_m1',
    target: 'non-git',
    proposal_sha256: null,
    unique_match_verified: true,
    clean_census_verified: true,
    source_check_note: 'Verified single From and Gmail headers manually',
    wire_verdict: 'approved',
    has_review_binding: false,
    version_locator_basis: 'Matched exact file SHA-256 cited in original sent body',
    has_local_ledger: false,
    trusted_session_confirmed: true,
    ...overrides,
  });

  // 持有账本时禁止借 manual_attested 绕过
  record({
    phase: 'impl', round: 1, attempt: 1, reviewer: 'grok', target: 'non-git', session: 'legacy_slug:rcpt_m1',
    source: goodFile, verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: makeManualProof(bytes(goodFile), { has_local_ledger: true }),
  }, 'manual_bypass_forbidden');

  // 无绑定串且缺版本定位依据拒绝
  record({
    phase: 'impl', round: 1, attempt: 1, reviewer: 'grok', target: 'non-git', session: 'legacy_slug:rcpt_m1',
    source: goodFile, verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: makeManualProof(bytes(goodFile), { version_locator_basis: null }),
  }, 'missing_version_locator_basis');

  // 五行合并坏信拒绝
  record({
    phase: 'impl', round: 1, attempt: 1, reviewer: 'grok', target: 'non-git', session: 'legacy_slug:rcpt_m1',
    source: mergedFile, verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: makeManualProof(bytes(mergedFile)),
  }, 'invalid_receipt_envelope');

  // 无 Python 环境下（仅提供 git 的隔离 PATH，不安装 dispatch_tool.py）合规 manual_attested 通过
  const gitOnlyDir = join(home, 'git_only_bin');
  mkdirSync(gitOnlyDir, { mode: 0o700 });
  const gitBin = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  symlinkSync(gitBin, join(gitOnlyDir, 'git'));
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', cli, 'record', id],
    {
      ...options,
      env: { ...options.env, PATH: gitOnlyDir },
      input: JSON.stringify({
        phase: 'impl', round: 1, attempt: 1, reviewer: 'grok', target: 'non-git', session: 'legacy_slug:rcpt_m1',
        delivery_status: 'delivered', preservation: 'verbatim', verdict: 'pass', coverage: 'complete', findings_counts: {},
        source: goodFile, dispatch_proof: makeManualProof(bytes(goodFile)),
      }),
    },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rec = JSON.parse(r.stdout);
  assert.equal(obj(state).attempts[0].external_evidence.mode, 'manual_attested');
  const retry = { reviewer: 'grok', session: 'legacy_slug:rcpt_m1', source: goodFile, findings_counts: {} };
  record({ ...retry, dispatch_proof: makeManualProof(bytes(goodFile), { peer: 'dot' }) }, 'attempt_conflict');
  record({ ...retry, round: 2, dispatch_proof: makeManualProof(bytes(goodFile)) }, 'manual_binding_mismatch');
  record({ ...retry, attempt: 2, dispatch_proof: makeManualProof(bytes(goodFile)) }, 'receipt_already_recorded');
  publish(rec.fingerprint, { author: 'grok' });
  assert.equal(run('verify', id).status, 'archived');
});

test('已录制尝试精确补件不调用 helper、不依赖已删除账本/临时目录，且禁止借补件首次入档', (t) => {
  const { home, start, run, source } = fixture(t);
  const helper = installStubHelper(home, 'agents');
  const { id, ev, record, publish } = start();
  const binding = {
    review_id: id, phase: 'impl', round: 1, target: 'non-git', proposal_sha256: 'none', required_reviewers: ['dot'],
  };
  const files = makeLedgerProofFiles(home, 'rep', { accepted_message_id: 'm99', review_binding: binding });
  const attemptInput = {
    phase: 'impl', round: 1, attempt: 1, reviewer: 'dot', target: 'non-git', session: 'rep_slug:m99',
    verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: { mode: 'ledger', ...files, task_slug: 'rep_slug', request_id: 'rep_r1_111111', trusted_session_confirmed: true },
  };
  const first = record(attemptInput);

  // 删除原账本、普查 JSON、甚至移除 dispatch_tool.py，再删除归档内 meta/md 模拟补件
  unlinkSync(files.ledger);
  unlinkSync(files.verify_receipt_json);
  rmSync(helper.base, { recursive: true, force: true });
  unlinkSync(join(ev, 'impl-r1-a1-dot.md'));
  unlinkSync(join(ev, 'impl-r1-a1-dot.meta.json'));

  // 同尝试重放补件成功且不依赖已删除账本和 helper
  const replayed = record(attemptInput);
  assert.equal(replayed.status, 'recorded');
  assert.ok(existsSync(join(ev, 'impl-r1-a1-dot.md')));
  assert.ok(existsSync(join(ev, 'impl-r1-a1-dot.meta.json')));

  // 篡改重放参数失败
  record({ ...attemptInput, session: 'rep_slug:other' }, 'attempt_conflict');

  // 绝不允许借补件路径首次入档新尝试（无 helper 必失败）
  record({ ...attemptInput, attempt: 2 }, 'missing_dispatch_helper');

  publish(first.fingerprint, { author: 'dot' });
  assert.equal(run('verify', id).status, 'archived');
});

test('多方分组表决、双审两种到达顺序、缺一路/反对阻断、跨轮减人防护与按人 Git 异常隔离', (t) => {
  const { home, cwd, env, start, run, source } = fixture(t);
  installStubHelper(home, 'agents');
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '-qm', 'c1', '--allow-empty');
  const c1 = git('rev-parse', 'HEAD');
  git('commit', '-qm', 'c2', '--allow-empty');
  const c2 = git('rev-parse', 'HEAD');

  // 两种到达顺序 (dot->grok 和 grok->dot) 均可完成双审
  for (const order of [['dot', 'grok'], ['grok', 'dot']]) {
    const { id, sid, record, publish } = start();
    let fp;
    for (let i = 0; i < order.length; i++) {
      const rev = order[i];
      const pf = makeLedgerProofFiles(home, `ord_${order[0]}_${rev}`, {
        accepted_message_id: `m_${rev}`,
        review_verdict: 'approved',
        review_binding: {
          review_id: id, phase: 'impl', round: 1, target: c1, proposal_sha256: 'none', required_reviewers: ['dot', 'grok'],
        },
      });
      fp = record({
        phase: 'impl', round: 1, attempt: i + 1, reviewer: rev, target: c1, session: `dual_${rev}:m_${rev}`,
        required_reviewers: ['dot', 'grok'], verdict: 'pass', coverage: 'complete', findings_counts: {},
        dispatch_proof: { mode: 'ledger', ...pf, task_slug: `dual_${rev}`, request_id: `r1_${rev}_111111`, trusted_session_confirmed: true },
      }).fingerprint;
      if (i === 0) {
        // 缺第二路时，禁止进 final 也禁止 publish pass
        record({ phase: 'final', round: 2, attempt: 1, reviewer: 'gemini', target: c1 }, 'implementation_not_approved');
        publish(fp, { final_target: c1, required_targets: { impl: c1 } }, 'unreviewed_target');
      }
    }
    const fin = record({ phase: 'final', round: 2, attempt: 1, reviewer: 'gemini', target: c1 });
    publish(fin.fingerprint, { author: 'mixed', final_target: c1, required_targets: { impl: c1, final: c1 } });
    assert.equal(run('verify', id).status, 'archived');
    assert.equal(run('verify-summary', sid).status, 'archived');
  }

  // 反对不可被另一路覆盖；同轮重试后放行；方案用户裁决逐人判定；跨轮减人阻断；按人 Git 异常隔离
  const { id, summary, record, publish } = start();
  const propSha = sha256(bytes(source));
  const pDot = makeLedgerProofFiles(home, 'p_dot', {
    accepted_message_id: 'mp1', review_verdict: 'changes_requested',
    review_binding: { review_id: id, phase: 'proposal', round: 1, target: c1, proposal_sha256: propSha, required_reviewers: ['dot', 'grok'] },
  });
  const pGrok = makeLedgerProofFiles(home, 'p_grok', {
    accepted_message_id: 'mp2', review_verdict: 'changes_requested',
    review_binding: { review_id: id, phase: 'proposal', round: 1, target: c1, proposal_sha256: propSha, required_reviewers: ['dot', 'grok'] },
  });
  record({
    phase: 'proposal', round: 1, attempt: 1, reviewer: 'dot', target: c1, session: 'ps_dot:mp1',
    proposal_source: source, required_reviewers: ['dot', 'grok'], verdict: 'needs_changes', coverage: 'complete', findings_counts: { P1: 1 },
    dispatch_proof: { mode: 'ledger', ...pDot, task_slug: 'ps_dot', request_id: 'p_dot_111111' },
  });
  record({
    phase: 'proposal', round: 1, attempt: 2, reviewer: 'grok', target: c1, session: 'ps_grok:mp2',
    proposal_source: source, required_reviewers: ['dot', 'grok'], verdict: 'needs_user_decision', disposition: 'User overruled Grok',
    coverage: 'complete', findings_counts: { P2: 1 },
    dispatch_proof: { mode: 'ledger', ...pGrok, task_slug: 'ps_grok', request_id: 'p_grok_111111' },
  });
  // Dot 仍为 needs_changes，Grok 的用户裁决不能替 Dot 表决
  const iTemp = record({ phase: 'impl', round: 1, attempt: 1, reviewer: 'codex', target: c1, required_reviewers: ['codex', 'gemini'] });
  record({ phase: 'impl', round: 1, attempt: 2, reviewer: 'gemini', target: c1, required_reviewers: ['codex', 'gemini'] });
  publish(
    record({ phase: 'impl', round: 1, attempt: 2, reviewer: 'gemini', target: c1, required_reviewers: ['codex', 'gemini'] }).fingerprint,
    { final_target: c1, required_targets: { proposal: c1, impl: c1 } },
    'unreviewed_target',
  );
  // 同轮重试让 Dot 通过（方案 R1 A3）-> 现在 proposal 两人都合规（dot pass + grok user decision + impl 存在）
  const pDot2 = makeLedgerProofFiles(home, 'p_dot2', {
    accepted_message_id: 'mp3', transport_round: 2, review_verdict: 'approved',
    review_binding: { review_id: id, phase: 'proposal', round: 1, target: c1, proposal_sha256: propSha, required_reviewers: ['dot', 'grok'] },
  });
  const pFixed = record({
    phase: 'proposal', round: 1, attempt: 3, reviewer: 'dot', target: c1, session: 'ps_dot:mp3',
    proposal_source: source, required_reviewers: ['dot', 'grok'], verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: { mode: 'ledger', ...pDot2, task_slug: 'ps_dot', request_id: 'p_dot_222222', trusted_session_confirmed: true },
  });
  assert.ok(iTemp.fingerprint);
  // proposal 是最后一条记录时，Grok 的 needs_user_decision 例外尚未进入后续实施，故拒绝发布
  publish(pFixed.fingerprint, { final_target: c1, required_targets: { proposal: c1, impl: c1 } }, 'unreviewed_target');

  // 跨轮减人防护：impl R1 有 [codex, gemini]，impl R2 减为 [codex] 缺处置阻断；带 user_decision + dispositions 通过
  record({ phase: 'impl', round: 2, attempt: 1, reviewer: 'codex', target: c2, required_reviewers: ['codex'] }, 'reviewer_group_reduced');
  record({
    phase: 'impl', round: 2, attempt: 1, reviewer: 'codex', target: c2, required_reviewers: ['codex'],
    group_change: { kind: 'user_decision', user_decision: 'Drop gemini', dispositions: { codex: 'wrong key' } },
  }, 'missing_removed_disposition');
  // 同一提交禁止借单人 relay_handoff 换人
  record({
    phase: 'impl', round: 2, attempt: 1, reviewer: 'codex', target: c2, required_reviewers: ['codex'],
    group_change: { kind: 'user_decision', user_decision: 'Drop gemini for R2', dispositions: { gemini: 'No open findings from R1' } },
  });
  record({
    phase: 'impl', round: 3, attempt: 1, reviewer: 'gemini', target: c2, required_reviewers: ['gemini'],
    group_change: { kind: 'relay_handoff', previous_target: c2, new_target: c2, prior_issues: 'none', dispositions: { codex: 'same commit' } },
  }, 'relay_handoff_requires_new_target');

  // 按人 Git 异常隔离：batch2 R1 A1 codex unexpected_git_state；gemini 交付不能解除 codex 异常，且禁止跨轮跳过
  record({
    phase: 'batch2', round: 1, attempt: 1, reviewer: 'codex', target: c1, required_reviewers: ['codex', 'gemini'],
    delivery_status: 'unexpected_git_state', source: undefined, verdict: null, coverage: 'failed', preservation: null, findings_counts: null,
  });
  const afterOther = record({
    phase: 'batch2', round: 1, attempt: 2, reviewer: 'gemini', target: c1, required_reviewers: ['codex', 'gemini'],
  });
  publish(afterOther.fingerprint, { final_target: c1, required_targets: { proposal: c1, impl: c2, batch2: c1 } }, 'git_anomaly_pending');
  record({ phase: 'batch2', round: 2, attempt: 1, reviewer: 'codex', target: c2, required_reviewers: ['codex', 'gemini'] }, 'git_anomaly_pending');

  // 同人 codex 对同目标 c1 完成核查并交付后解除异常
  const cleared = record({
    phase: 'batch2', round: 1, attempt: 3, reviewer: 'codex', target: c1, required_reviewers: ['codex', 'gemini'],
  });
  publish(cleared.fingerprint, { author: 'mixed', final_target: c1, required_targets: { proposal: c1, impl: c2, batch2: c1 } });
  const sum = obj(summary);
  assert.equal(sum.rounds.find((r) => r.phase === 'impl' && r.round === 2).group_change_disposed, true);
  assert.ok(!readFileSync(summary, 'utf8').includes('Drop gemini for R2'));
});

test('旧快照字节兼容、混合新旧轮判断与禁止借旧未核外审新发布通过', (t) => {
  const { home, start, run, source } = fixture(t);
  installStubHelper(home, 'agents');
  const { id, sid, dir, ev, state, main, summary, record, publish } = start();

  // 构造旧格式 state.json（无 required_reviewers / external_evidence 的 dot pass）
  const reportData = bytes(source);
  const reportSha = sha256(reportData);
  const legacyAttempt = {
    phase: 'impl', round: 1, attempt: 1, reviewer: 'dot', target: 'non-git', session: 'old_slug:m0',
    requested_model: null, reported_model: null, requested_effort: null, reported_effort: null,
    delivery_status: 'delivered', verdict: 'pass', coverage: 'complete', disposition: null,
    preservation: 'verbatim', note: null, missing_reason: null, findings_counts: {},
    evidence: `evidence/${id}/impl-r1-a1-dot.md`, bytes: reportData.length, sha256: reportSha,
    proposal_ref: null, proposal_bytes: null, proposal_sha256: null,
  };
  const legacyPub = {
    task: 'legacy task', author: 'codex', body: 'legacy body', final_target: 'non-git',
    required_targets: { impl: 'non-git' }, final_verdict: 'pass', final_coverage: 'complete',
    in_repo: 'not_applicable', in_repo_record: null,
  };
  const curState = obj(state);
  const legacyState = { ...curState, attempts: [legacyAttempt], publication: legacyPub };
  writeFileSync(state, JSON.stringify(legacyState, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(ev, 'impl-r1-a1-dot.md'), reportData, { mode: 0o600 });
  writeFileSync(join(ev, 'impl-r1-a1-dot.meta.json'), JSON.stringify({
    review_id: id, summary_id: sid, ...legacyAttempt, idempotency_key: ['impl', 1, 1, 'old_slug:m0'],
  }, null, 2) + '\n', { mode: 0o600 });

  // recover 恢复旧快照并生成不含 required_reviewers 键的旧兼容摘要；verify 与同内容重放 publish 不降级
  const recovered = run('recover', id);
  assert.equal(recovered.status, 'archived');
  assert.equal(run('verify', id).status, 'archived');
  assert.equal(run('verify-summary', sid).status, 'archived');
  assert.equal(Object.hasOwn(obj(summary).rounds[0], 'required_reviewers'), false);
  assert.equal(publish(recovered.fingerprint, legacyPub).status, 'archived');

  // 禁止借旧未核外审进入新 final，也禁止新发布通过
  record({ phase: 'final', round: 2, attempt: 1, reviewer: 'gemini', target: 'non-git' }, 'legacy_external_pass_unverified');
  publish(recovered.fingerprint, { ...legacyPub, body: 'updated body' }, 'legacy_external_pass_unverified');

  // 重新独立核查并以明确证据另录合规尝试后，方可进入 final 与新发布通过
  const pf = makeLedgerProofFiles(home, 'reverify', {
    accepted_message_id: 'm_new', review_verdict: 'approved',
    review_binding: { review_id: id, phase: 'impl', round: 1, target: 'non-git', proposal_sha256: 'none', required_reviewers: ['dot'] },
  });
  record({
    phase: 'impl', round: 1, attempt: 2, reviewer: 'dot', target: 'non-git', session: 'old_slug:m_new',
    verdict: 'pass', coverage: 'complete', findings_counts: {},
    dispatch_proof: { mode: 'ledger', ...pf, task_slug: 'old_slug', request_id: 'old_r1_222222', trusted_session_confirmed: true },
  });
  const fin = record({ phase: 'final', round: 2, attempt: 1, reviewer: 'gemini', target: 'non-git' });
  publish(fin.fingerprint, {
    task: 'mixed task', author: 'mixed', body: 'reverified', final_target: 'non-git',
    required_targets: { impl: 'non-git', final: 'non-git' }, final_verdict: 'pass', final_coverage: 'complete',
  });
  assert.equal(run('verify', id).status, 'archived');
  assert.equal(run('verify-summary', sid).status, 'archived');
  // 混合新旧轮：第 1 条旧记录无 required_reviewers，新记录有 required_reviewers
  const rounds = obj(summary).rounds;
  assert.equal(Object.hasOwn(rounds[0], 'required_reviewers'), false);
  assert.deepEqual(rounds[1].required_reviewers, ['dot']);
  assert.deepEqual(rounds[2].required_reviewers, ['gemini']);
  const downgraded = obj(summary);
  delete downgraded.rounds[2].required_reviewers;
  writeFileSync(summary, JSON.stringify(downgraded));
  run('verify-summary', sid, null, 'invalid_required_reviewers');
});

test('未核验材料不能用方案用户裁决例外参与表决', (t) => {
  const { start, source } = fixture(t);
  const { record } = start();
  record({ phase: 'proposal', proposal_source: source, reviewer: 'dot', source: undefined,
    preservation: 'withheld', note: 'unavailable', verdict: 'needs_user_decision', disposition: 'accepted',
    dispatch_proof: { mode: 'unverified_non_pass', reason: 'missing receipt' } }, 'unverified_external_verdict');
});

test('旧版按阶段解除的 Git 异常可恢复，新增通过仍须按人核查', (t) => {
  const { start, run } = fixture(t);
  const { record, publish, state, ev, id, sid } = start();
  record({ reviewer: 'codex', required_reviewers: ['codex', 'gemini'], delivery_status: 'unexpected_git_state',
    source: undefined, verdict: null, coverage: 'failed', preservation: null, findings_counts: null });
  record({ attempt: 2, required_reviewers: ['codex', 'gemini'] });
  const s = obj(state);
  for (const a of s.attempts) {
    delete a.required_reviewers;
    const path = join(ev, `impl-r1-a${a.attempt}-${a.reviewer}.meta.json`);
    const meta = obj(path);
    delete meta.required_reviewers;
    writeFileSync(path, JSON.stringify(meta, null, 2) + '\n');
  }
  s.publication = { task: 'old', author: 'codex', body: 'old', final_target: 'non-git',
    required_targets: { impl: 'non-git' }, final_verdict: 'pass', final_coverage: 'complete',
    in_repo: 'not_applicable', in_repo_record: null };
  writeFileSync(state, JSON.stringify(s, null, 2) + '\n');
  const recovered = run('recover', id);
  assert.equal(run('verify', id).status, 'archived');
  assert.equal(run('verify-summary', sid).status, 'archived');
  publish(recovered.fingerprint, {}, 'git_anomaly_pending');
});

test('未核验外审不能解除 Git 异常并跨轮跳过核查', (t) => {
  const { record, publish } = fixture(t).start();
  record({ reviewer: 'dot', delivery_status: 'unexpected_git_state', source: undefined,
    verdict: null, coverage: 'failed', preservation: null, findings_counts: null });
  const pending = record({ reviewer: 'dot', attempt: 2, source: undefined, preservation: 'withheld',
    note: 'no original', verdict: null, dispatch_proof: { mode: 'unverified_non_pass', reason: 'missing receipt' } });
  publish(pending.fingerprint, { final_verdict: null }, 'git_anomaly_pending');
  record({ reviewer: 'dot', round: 2, delivery_status: 'delivery_failed', source: undefined,
    verdict: null, coverage: 'failed', preservation: null, findings_counts: null }, 'git_anomaly_pending');
});

test('方案用户裁决后仅录合并终审不能替代后续实施', (t) => {
  const { start, source } = fixture(t);
  const { record, publish } = start();
  record({ phase: 'proposal', proposal_source: source, verdict: 'needs_user_decision', disposition: 'user decided' });
  const end = record({ phase: 'combined-final' });
  publish(end.fingerprint, { required_targets: { proposal: 'non-git', 'combined-final': 'non-git' } }, 'unreviewed_target');
});

test('外审旧通过不能换号覆盖新反对，迟到的旧传输轮不能倒序表决', (t) => {
  const { home, start, run } = fixture(t);
  installStubHelper(home);
  const { id, record, publish, state } = start();
  const vote = (n, attempt, approved, mid = 'msg' + n) => ({
    reviewer: 'dot', attempt, session: 'same_lane', verdict: approved ? 'pass' : 'needs_changes',
    dispatch_proof: {
      task_slug: 'same_lane', request_id: 'req' + n, trusted_session_confirmed: true,
      ...makeLedgerProofFiles(home, 'lane' + n, {
        accepted_message_id: mid, transport_round: n, review_verdict: approved ? 'approved' : 'changes_requested',
        review_binding: { review_id: id, phase: 'impl', round: 1, target: 'non-git', proposal_sha256: 'none', required_reviewers: ['dot'] },
      }),
    },
  });
  const first = vote(1, 1, true);
  record(first);
  const stop = record(vote(3, 2, false));
  const before = bytes(state);
  record({ ...first, attempt: 3 }, 'receipt_already_recorded');
  record(vote(2, 3, true), 'stale_receipt_attempt');
  record(vote(3, 3, true, 'other'), 'request_already_recorded');
  assert.deepEqual(bytes(state), before);
  publish(stop.fingerprint, {}, 'unreviewed_target');
  record({ phase: 'final', round: 2 }, 'implementation_not_approved');
  publish(record(vote(4, 3, true)).fingerprint);
  assert.equal(run('verify', id).status, 'archived');
});

test('worktree evidence survives replay and mixed publication without exposing paths in summaries', t => {
  const {cwd, env, start, run} = fixture(t);
  const git = (...args) => execFileSync('git',args,{cwd,env,encoding:'utf8'}).trim();
  git('init','-q');
  git('commit','-qm','first','--allow-empty');
  const head = git('rev-parse','HEAD');
  const digest = value => createHash('sha256').update(value).digest('hex');
  const draft = text => {
    const worktree = {files:[{path:'draft.md',sha256:digest(text)},{path:'gone',sha256:null}],indexSha256:digest('[]')};
    return {target:'wt:' + head + ':' + digest(JSON.stringify(worktree)), worktree};
  };
  const a = draft('a'), b = draft('b');
  const {record,publish,id,sid,main,summary} = start();
  record({...a,phase:'proposal',proposal_sha256:digest('p')},'invalid_identifier');
  record({...a,reviewer:'dot'},'invalid_identifier');
  record({...a,required_reviewers:['gemini','grok']},'external_worktree_review');
  record({...a,worktree:b.worktree},'worktree_digest_mismatch');
  record({phase:'proposal',target:head,proposal_sha256:digest('p')});
  const first = record({...a,verdict:'needs_changes'});
  assert.equal(record({...a,verdict:'needs_changes'}).fingerprint,first.fingerprint);
  record({...b,attempt:2},'changed_attempt_target');
  record({...b,round:2,reviewer:'codex',group_change:{kind:'relay_handoff',previous_target:a.target,
    new_target:b.target,prior_issues:'fix',dispositions:{gemini:'revised'}}},'invalid_identifier');
  const last = record({...b,round:2});
  const required_targets = {proposal:head,impl:b.target};
  publish(last.fingerprint,{required_targets,final_target:a.target},'stale_final_target');
  publish(last.fingerprint,{required_targets:{...required_targets,proposal:a.target},final_target:b.target},'unreviewed_target');
  publish(last.fingerprint,{required_targets,final_target:b.target});
  assert.equal(run('verify',id).status,'archived');
  assert.equal(run('verify-summary',sid).status,'archived');
  assert.match(bytes(main).toString(),/draft\.md/);
  assert.doesNotMatch(bytes(summary).toString(),/draft\.md|wt:/);
  const end = record({...b,phase:'final',round:3});
  publish(end.fingerprint,{required_targets:{...required_targets,final:b.target},final_target:b.target});
});

test('non-Git projects cannot use worktree targets', t => {
  fixture(t).start().record({target:'wt:'+'a'.repeat(40)+':'+'b'.repeat(64)},'invalid_choice');
});
