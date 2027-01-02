// Local external archives only. The caller decides destination, disclosure and verdict.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';

type Json = Record<string, unknown>;
const uid = process.getuid?.();
const MiB = 1024 * 1024;
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const nonce = (n = 6) => randomBytes(n).toString('hex');
const json = (x: unknown) => JSON.stringify(x, null, 2) + '\n';
const info = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const date = '\\d{4}-\\d{2}-\\d{2}';
const slug = '[a-z0-9][a-z0-9_-]{0,63}';
const reviewId = new RegExp('^' + date + '-' + slug + '-[a-f0-9]{4}$');
const summaryId = new RegExp('^' + date + '-[a-f0-9]{8}$');
const sha = /^[a-f0-9]{64}$/;
const phaseName = /^(?:proposal|impl|final|batch[1-9]\d*(?:-final)?|combined-final)$/;

class ArchiveError extends Error {
  details?: Json;
  constructor(message: string, details?: Json) {
    super(message);
    this.details = details;
  }
}

function check(condition: unknown, error: string): asserts condition {
  if (!condition) throw new ArchiveError(error);
}

function object(value: unknown, keys?: string): Json {
  check(value && typeof value === 'object' && !Array.isArray(value), 'expected_object');
  if (keys) {
    const allowed = keys.split(' ');
    check(Object.keys(value).every((k) => allowed.includes(k)), 'unknown_field');
  }
  return value as Json;
}

function text(value: unknown, max = 4096): string {
  check(typeof value === 'string' && value.trim() && !value.includes('\0') && value.length <= max, 'invalid_text');
  return value;
}

function token(value: unknown, pattern: RegExp): string {
  const s = text(value);
  check(pattern.test(s), 'invalid_identifier');
  return s;
}

function one(value: unknown, choices: string) {
  check(typeof value === 'string' && choices.split(' ').includes(value), 'invalid_choice');
  return value;
}

function integer(value: unknown, min = 1): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min, 'invalid_integer');
  return value;
}

function utf8(data: Buffer, max: number) {
  check(data.length <= max && !data.includes(0), 'invalid_size_or_encoding');
  const result = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  check(result.trim(), 'empty_input');
  return result;
}

async function stdin() {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= MiB, 'input_too_large');
    buffers.push(chunk);
  }
  return object(JSON.parse(utf8(Buffer.concat(buffers), MiB)));
}

function directory(path: string, create = false, parent = false) {
  if (create && !info(path)) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const s = info(path);
  check(s?.isDirectory() && s.uid === uid && realpathSync(path) === path &&
    (parent ? !(s.mode & 0o022) : (s.mode & 0o7777) === 0o700), 'unsafe_directory');
  return path;
}

// HOME and the input's parent may use the macOS /var or /tmp aliases.
// Archive directories have already been checked from the canonical home down.
function read(path: string, max = 16 * MiB, source = false): Buffer {
  const before = info(path);
  check(before && before.isFile() && before.uid === uid && before.size <= max && before.nlink === 1 &&
    (source || (before.mode & 0o7777) === 0o600), 'unsafe_or_missing_file');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    check(s.dev === before.dev && s.ino === before.ino && s.size === before.size, 'file_changed');
    const bytes = readFileSync(fd);
    check(bytes.length === s.size, 'file_changed');
    return bytes;
  } finally { closeSync(fd); }
}

const parseFile = (path: string) => object(JSON.parse(utf8(read(path), 16 * MiB)));

function put(path: string, data: string | Buffer, replace = false) {
  const bytes = Buffer.from(data);
  check(bytes.length <= 16 * MiB, 'archive_file_too_large');
  if (replace) read(path);
  const tmp = join(dirname(path), '.tmp.' + nonce());
  writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
  try {
    check(read(tmp).equals(bytes), 'temporary_write_failed');
    if (replace) renameSync(tmp, path);
    else linkSync(tmp, path); // exclusive publication, never overwrite a racing claim
  } finally { if (info(tmp)) unlinkSync(tmp); }
  check(read(path).equals(bytes), 'readback_failed');
}

function unlocked(path: string) {
  if (!info(path)) return;
  let pid: number | null = null;
  try { pid = integer(parseFile(path).pid); } catch { /* owner may still be writing */ }
  throw new ArchiveError('locked', { lock_path: path, holder_pid: pid });
}

function locked<T>(path: string, action: () => T) {
  try { writeFileSync(path, json({ pid: process.pid }), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    unlocked(path);
    throw new ArchiveError('locked', { lock_path: path, holder_pid: null });
  }
  try { return action(); } finally { unlinkSync(path); }
}

function git(...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'],
  }).replace(/\n$/, '');
}

function workspace() {
  check(!['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'].some((k) => process.env[k]),
    'git_environment_override');
  const cwd = realpathSync(process.cwd());
  let common;
  try { common = git('rev-parse', '--path-format=absolute', '--git-common-dir'); }
  catch (e) {
    const error = e as { status?: number; stderr?: string };
    check(error.status === 128 && error.stderr?.startsWith('fatal: not a git repository (or any of the parent directories):'),
      'git_status_unknown');
    return { cwd, identity: cwd, name: basename(cwd), git: false };
  }
  check(realpathSync(git('rev-parse', '--show-toplevel')) === cwd, 'run_from_worktree_root');
  const first = git('worktree', 'list', '--porcelain', '-z').split('\0')[0].replace(/^worktree /, '');
  return { cwd, identity: realpathSync(common), name: basename(first || common), git: true };
}

function contains(parent: string, path: string) {
  const tail = relative(parent, path);
  return tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail);
}

function project(create: boolean) {
  const w = workspace();
  const home = directory(realpathSync(homedir()), false, true);
  const agents = join(home, '.agents');
  const root = join(agents, 'reviews');
  for (const path of [w.cwd, w.identity]) {
    check(!contains(path, root) && !contains(root, path), 'workspace_overlaps_archive');
  }
  directory(agents, create, true);
  directory(root, create);
  const identify = () => {
    let selected: { dir: string; id: string } | undefined;
    let uncertain = false;
    const ids = new Set<string>();
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) { uncertain = true; continue; }
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      let identity, id;
      try {
        const record = parseFile(join(directory(dir), '.identity'));
        identity = text(record.canonical_identity);
        id = token(record.workspace_id, /^[a-f0-9]{8,64}$/);
        check(digest(identity).startsWith(id), 'invalid_workspace_id');
      } catch { uncertain = true; continue; }
      check(!ids.has(id), 'duplicate_workspace_id');
      ids.add(id);
      if (identity === w.identity) {
        check(!selected, 'duplicate_identity');
        selected = { dir, id };
      }
    }
    if (selected) return selected;
    check(create && !uncertain, 'project_missing_or_identity_uncertain');
    const hash = digest(w.identity);
    let id = hash.slice(0, 8);
    while (ids.has(id)) {
      check(id.length < hash.length, 'identity_collision');
      id = hash.slice(0, id.length + 1);
    }
    const name = w.name.replace(/\.git$/i, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, 64) || 'workspace';
    const dir = join(root, info(join(root, name)) ? name + '-' + id : name);
    mkdirSync(dir, { mode: 0o700 });
    put(join(directory(dir), '.identity'), json({ canonical_identity: w.identity, workspace_id: id, display_name: name }));
    return { dir, id };
  };
  const { dir, id } = create ? locked(join(root, '.register.lock'), identify) : identify();
  const summaries = directory(join(dir, 'summaries'), create);
  return { dir, id, summaries, home, ...w };
}

type Project = ReturnType<typeof project>;

function deliverySpec(input: unknown) {
  const v = object(input, 'base scenarios check_argv');
  const base = target(v.base, true);
  check(Array.isArray(v.scenarios) && v.scenarios.length > 0 && v.scenarios.length <= 64, 'invalid_scenarios');
  const scenarios = v.scenarios.map(id => token(id, /^[a-z0-9][a-z0-9_-]{0,63}$/));
  check(new Set(scenarios).size === scenarios.length, 'duplicate_scenario');
  const argv = v.check_argv;
  check(argv === undefined || (Array.isArray(argv) && argv.length > 0 && argv.length <= 128), 'invalid_check');
  return { base, scenarios, ...(argv && { check_argv: argv.map(arg => text(arg)) }) };
}

function actualCommit(ref: unknown) {
  const name = ref === 'HEAD' ? ref : target(ref, true);
  const oid = git('rev-parse', '--verify', name + '^{commit}');
  check(name === 'HEAD' || oid === name, 'expected_full_commit');
  return oid;
}

function approvedReport(report: Buffer, ids: string[]) {
  const lines = utf8(report, 2 * MiB).split(/\r?\n/).filter(line => /^\s*RELAY_RESULT\b/.test(line));
  check(lines.length === 1 && lines[0].startsWith('RELAY_RESULT {'), 'missing_or_ambiguous_result');
  const result = object(JSON.parse(lines[0].slice('RELAY_RESULT '.length)), 'verdict scenarios');
  check(result.verdict === 'pass' && Array.isArray(result.scenarios), 'delivery_not_approved');
  const pending = new Set(ids);
  for (const item of result.scenarios) {
    const c = object(item, 'id action passed command observed');
    check(pending.delete(text(c.id)) && c.action === 'ran' && c.passed === true, 'scenario_not_verified');
    text(c.command);
    text(c.observed);
  }
  check(!pending.size, 'missing_scenario');
}

type Binding = Pick<Attempt, 'phase' | 'round' | 'reviewer' | 'target'>;

function scope(s: State, row: Binding, prior: Attempt[]) {
  check(s.strict && ['impl', 'final', 'combined-final'].includes(row.phase), 'strict_delivery_required');
  check(!prior.some(a => a.phase.startsWith('batch')) || row.phase === 'combined-final', 'combined_final_required');
  check(row.reviewer === 'codex' || row.reviewer === 'gemini', 'local_reviewer_required');
  const author = row.reviewer === 'codex' ? 'gemini' : 'codex';
  return { id: s.review_id, ...s.strict, author, reviewer: row.reviewer, phase: row.phase, round: row.round,
    target: row.target, prior: digest(json(prior)) };
}

// Keep the journal lock out of the reviewer process. Bind the receipt to the
// exact prefix instead. A concurrent record makes this run ineligible for reuse.
export function openDelivery(id: string, base: string, row: Binding, checkArgv?: string) {
  const p = project(false);
  const dir = directory(join(directory(join(p.dir, 'evidence')), token(id, reviewId)));
  unlocked(join(dir, '.write.lock'));
  const s = loadState(parseFile(join(dir, 'state.json')), p, id);
  const binding = scope(s, row, s.attempts);
  // Reject invalid phase transitions before launching a reviewer.
  const previous = s.attempts.filter(a => a.phase === row.phase && a.round === row.round).at(-1);
  next(s.attempts, { ...row, attempt: (previous?.attempt ?? 0) + 1, required_reviewers: [row.reviewer],
    delivery_status: 'delivered', verdict: null, proposal_sha256: null, coverage: 'limited' }, { enforceNewExternalEvidence: true, isGit: p.git });
  check(p.git && base === binding.base && actualCommit('HEAD') === binding.target, 'delivery_scope_mismatch');
  let argv: string[] | undefined;
  try { argv = checkArgv === undefined ? undefined : JSON.parse(checkArgv); }
  catch { throw new ArchiveError('invalid_check'); }
  check(equal(argv, binding.check_argv), 'delivery_command_mismatch');
  for (const prior of new Set(s.attempts.map(a => a.target))) {
    check(actualCommit(prior) === prior, 'invalid_prior_commit');
    git('merge-base', '--is-ancestor', prior, row.target);
  }
  return {
    binding,
    capture(session: string, path: string, unchanged: () => boolean) {
      const report = read(path, 2 * MiB, true);
      approvedReport(report, binding.scenarios);
      check(session && !s.attempts.some(a => a.session === session), 'fresh_session_required');
      let machine;
      if (argv) {
        // Only run the explicit, plan-bound argv. Never execute archived input.
        check(unchanged(), 'workspace_changed');
        const proc = spawnSync(argv[0], argv.slice(1), { shell: false, timeout: 300000, killSignal: 'SIGKILL',
          maxBuffer: 8 * MiB, stdio: ['ignore', 'pipe', 'pipe'] });
        check(unchanged(), 'workspace_changed');
        check(!proc.error && proc.status === 0, 'delivery_check_failed');
        machine = { exit: proc.status, stdout: digest(proc.stdout), stderr: digest(proc.stderr) };
      }
      check(unchanged(), 'workspace_changed');
      const bytes = json({ binding, session, report: digest(report), machine });
      const hash = digest(bytes);
      put(join(directory(join(dir, 'receipts'), true), hash + '.json'), bytes);
      return { receipt_sha256: hash, machine };
    },
  };
}

function verifyReceipt(dir: string, s: State, a: Attempt, index: number, report: Buffer) {
  const hash = a.receipt_sha256!;
  const bytes = read(join(directory(join(dir, 'receipts')), hash + '.json'));
  check(digest(bytes) === hash, 'delivery_receipt_mismatch');
  const receipt = object(JSON.parse(utf8(bytes, 2 * MiB)), 'binding session report machine');
  const prior = s.attempts.slice(0, index);
  const expected = scope(s, a, prior);
  check(equal(expected, receipt.binding) && a.session && receipt.session === a.session &&
    !prior.some(r => r.session === a.session) && receipt.report === digest(report) &&
    a.preservation === 'verbatim' && a.verdict === 'pass', 'delivery_receipt_mismatch');
  if (expected.check_argv) {
    const machine = object(receipt.machine, 'exit stdout stderr');
    check(machine.exit === 0, 'delivery_check_failed');
    token(machine.stdout, sha);
    token(machine.stderr, sha);
  } else check(receipt.machine === undefined, 'unexpected_check');
  approvedReport(report, expected.scenarios);
}

function strictDecision(s: State) {
  if (!s.strict || s.publication?.final_verdict !== 'pass') return;
  const a = s.attempts.at(-1)!;
  check(a.receipt_sha256 && equal(a.required_reviewers, [a.reviewer]), 'strict_receipt_required');
  check(scope(s, a, s.attempts.slice(0, -1)).author === s.publication.author, 'delivery_author_mismatch');
}

function initialize(p: Project, name: string, strict?: ReturnType<typeof deliverySpec>) {
  if (strict) {
    check(p.git && actualCommit(strict.base) === strict.base, 'git_base_required');
    git('merge-base', '--is-ancestor', strict.base, 'HEAD');
  }
  const ev = directory(join(p.dir, 'evidence'), true);
  const now = new Date();
  const day = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  let review_id, summary_id, dir;
  for (;;) {
    review_id = day + '-' + name + '-' + nonce(2);
    dir = join(ev, review_id);
    if (info(join(p.dir, review_id + '.md'))) continue;
    try { mkdirSync(dir, { mode: 0o700 }); break; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  }
  directory(dir);
  for (;;) {
    summary_id = day + '-' + nonce(4);
    if (info(join(p.summaries, summary_id + '.json'))) continue;
    try {
      put(join(p.summaries, '.' + summary_id + '.reserved'), json({ review_id, summary_id }));
      break;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  }
  const state = { version: 1, identity: p.identity, review_id, summary_id, ...(strict && { strict }), attempts: [], publication: null };
  put(join(dir, 'state.json'), json(state));
  return { status: 'initialized', review_id, summary_id, fingerprint: digest(json(state)) };
}

const deliveries = 'delivered review_blocked delivery_failed unexpected_git_state';
const modes = 'verbatim redacted chat_copy_unverified withheld';
const verdicts = 'pass needs_changes needs_user_decision';
const coverage = 'complete limited failed';
const roles = 'codex gemini dot grok';
const roleSet = new Set(roles.split(' '));
const externalRoles = new Set(['dot', 'grok']);
const authors = roles + ' mixed';
const brief = (v: unknown) => v == null ? null : text(v, 256);
const target = (v: unknown, git: boolean) =>
  git ? token(v, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) : one(v, 'non-git');

// Only local implementation/final attempts may identify uncommitted files.
// Keep target() strict for dispatch proofs and both sides of a repair handoff.
function attemptTarget(value: unknown, git: boolean, stage: string, reviewer: string) {
  if (git && stage !== 'proposal' && (reviewer === 'gemini' || reviewer === 'codex') &&
      typeof value === 'string' && value.startsWith('wt:')) {
    return token(value, /^wt:(?:[a-f0-9]{40}|[a-f0-9]{64}):[a-f0-9]{64}$/);
  }
  return target(value, git);
}

function worktreeEvidence(input: unknown, version: string) {
  const raw = object(input, 'files indexSha256');
  check(Array.isArray(raw.files) && raw.files.length, 'missing_worktree_files');
  let previous = '';
  const files = raw.files.map(item => {
    const file = object(item, 'path sha256');
    const path = text(file.path);
    check(path > previous && !/[\\\x00-\x1f]/u.test(path) && path.split('/').every(part =>
      part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'), 'invalid_worktree_path');
    previous = path;
    return { path, sha256: file.sha256 === null ? null : token(file.sha256, sha) };
  });
  const evidence = { files, indexSha256: token(raw.indexSha256, sha) };
  check(version.endsWith(':' + digest(JSON.stringify(evidence))), 'worktree_digest_mismatch');
  return evidence;
}

const dispatchSlugRe = /^[a-z0-9_]{1,48}$/;
const dispatchReqIdRe = /^[a-z0-9_]{1,64}$/;
const dispatchAgentIdRe = /^[a-z0-9_]{1,32}$/;
const dispatchHeaderKeys = [
  'protocol', 'kind', 'task_slug', 'request_id', 'in_reply_to', 'from', 'to', 'mode', 'reply_policy',
] as const;
const dispatchHeaderSet = new Set<string>(dispatchHeaderKeys);
const dispatchHeaderLineRe = /^([a-z_]+): ([^\r\n]+)$/;
const embeddedCtrlFieldRe = /\s+(?:protocol|kind|task_slug|request_id|in_reply_to|from|to|mode|reply_policy):/;
const verdictLineRe = /^review_verdict: (approved|changes_requested)$/;

function bool(value: unknown): boolean {
  check(typeof value === 'boolean', 'invalid_boolean');
  return value;
}

function requiredReviewers(value: unknown, member: string): string[] {
  check(Array.isArray(value) && value.length > 0, 'invalid_required_reviewers');
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const r = one(value[i], roles);
    if (i > 0) check(out[i - 1] < r, 'invalid_required_reviewers');
    out.push(r);
  }
  check(out.includes(member), 'reviewer_not_in_required_reviewers');
  return out;
}

type GroupChange =
  | { kind: 'user_decision'; user_decision: string; dispositions: Record<string, string> }
  | {
      kind: 'relay_handoff';
      previous_target: string;
      new_target: string;
      prior_issues: string;
      dispositions: Record<string, string>;
    };

function parseDispositions(value: unknown): Record<string, string> {
  const obj = object(value);
  const keys = Object.keys(obj);
  check(keys.length > 0, 'invalid_group_change');
  const out: Record<string, string> = {};
  for (const k of keys) {
    check(roleSet.has(k), 'invalid_group_change');
    out[k] = text(obj[k]);
  }
  return out;
}

function parseGroupChange(value: unknown, isGit: boolean): GroupChange {
  const raw = object(value);
  const kind = one(raw.kind, 'user_decision relay_handoff');
  if (kind === 'user_decision') {
    object(raw, 'kind user_decision dispositions');
    return {
      kind: 'user_decision',
      user_decision: text(raw.user_decision),
      dispositions: parseDispositions(raw.dispositions),
    };
  }
  object(raw, 'kind previous_target new_target prior_issues dispositions');
  return {
    kind: 'relay_handoff',
    previous_target: target(raw.previous_target, isGit),
    new_target: target(raw.new_target, isGit),
    prior_issues: text(raw.prior_issues),
    dispositions: parseDispositions(raw.dispositions),
  };
}

type ExternalEvidence =
  | {
      mode: 'ledger';
      proof_schema_version: 'accepted-receipt-v1';
      task_slug: string;
      request_id: string;
      sent_message_id: string;
      sent_body_sha256: string;
      accepted_message_id: string;
      accepted_body_sha256: string;
      verify_receipt_sha256: string;
      transport_round?: number;
      wire_verdict: 'approved' | 'changes_requested' | null;
      source_trust: 'correlated_only' | 'source_verified';
      transport_auth_passed: boolean;
      trusted_session_confirmed: boolean;
    }
  | {
      mode: 'manual_attested';
      reason: string;
      operator_confirmation: string;
      task_slug: string;
      request_id: string;
      sent_message_id: string;
      sent_body_sha256: string;
      accepted_message_id: string;
      accepted_body_sha256: string;
      source_check_note: string;
      wire_verdict: 'approved' | 'changes_requested' | null;
      has_review_binding: boolean;
      version_locator_basis: string | null;
      trusted_session_confirmed: boolean;
    }
  | {
      mode: 'unverified_non_pass';
      reason: string;
    };

function parseWireVerdict(value: unknown): 'approved' | 'changes_requested' | null {
  if (value === null) return null;
  return one(value, 'approved changes_requested') as 'approved' | 'changes_requested';
}

function transportRound(value: unknown) {
  const n = integer(value);
  check(n <= 5, 'invalid_transport_round');
  return n;
}

function parseExternalEvidence(value: unknown): ExternalEvidence {
  const raw = object(value);
  const mode = one(raw.mode, 'ledger manual_attested unverified_non_pass');
  if (mode === 'ledger') {
    object(
      raw,
      'mode proof_schema_version task_slug request_id sent_message_id sent_body_sha256 ' +
        'accepted_message_id accepted_body_sha256 verify_receipt_sha256 wire_verdict transport_round ' +
        'source_trust transport_auth_passed trusted_session_confirmed',
    );
    check(raw.proof_schema_version === 'accepted-receipt-v1', 'incompatible_proof_version');
    return {
      mode: 'ledger',
      proof_schema_version: 'accepted-receipt-v1',
      task_slug: token(raw.task_slug, dispatchSlugRe),
      request_id: token(raw.request_id, dispatchReqIdRe),
      sent_message_id: text(raw.sent_message_id, 256),
      sent_body_sha256: token(raw.sent_body_sha256, sha),
      accepted_message_id: text(raw.accepted_message_id, 256),
      accepted_body_sha256: token(raw.accepted_body_sha256, sha),
      verify_receipt_sha256: token(raw.verify_receipt_sha256, sha),
      // Older v1 snapshots omitted the lane sequence. Preserve their exact projection.
      ...(raw.transport_round === undefined ? {} : { transport_round: transportRound(raw.transport_round) }),
      wire_verdict: parseWireVerdict(raw.wire_verdict),
      source_trust: one(raw.source_trust, 'correlated_only source_verified') as 'correlated_only' | 'source_verified',
      transport_auth_passed: bool(raw.transport_auth_passed),
      trusted_session_confirmed: bool(raw.trusted_session_confirmed),
    };
  }
  if (mode === 'manual_attested') {
    object(
      raw,
      'mode reason operator_confirmation task_slug request_id sent_message_id sent_body_sha256 ' +
        'accepted_message_id accepted_body_sha256 source_check_note wire_verdict ' +
        'has_review_binding version_locator_basis trusted_session_confirmed',
    );
    const hasBinding = bool(raw.has_review_binding);
    const basis = raw.version_locator_basis == null ? null : text(raw.version_locator_basis);
    check(hasBinding || basis !== null, 'missing_version_locator_basis');
    return {
      mode: 'manual_attested',
      reason: text(raw.reason),
      operator_confirmation: text(raw.operator_confirmation),
      task_slug: token(raw.task_slug, dispatchSlugRe),
      request_id: token(raw.request_id, dispatchReqIdRe),
      sent_message_id: text(raw.sent_message_id, 256),
      sent_body_sha256: token(raw.sent_body_sha256, sha),
      accepted_message_id: text(raw.accepted_message_id, 256),
      accepted_body_sha256: token(raw.accepted_body_sha256, sha),
      source_check_note: text(raw.source_check_note),
      wire_verdict: parseWireVerdict(raw.wire_verdict),
      has_review_binding: hasBinding,
      version_locator_basis: basis,
      trusted_session_confirmed: bool(raw.trusted_session_confirmed),
    };
  }
  object(raw, 'mode reason');
  return { mode: 'unverified_non_pass', reason: text(raw.reason) };
}

function checkTrustedAncestors(realPath: string) {
  let cur = dirname(realPath);
  for (;;) {
    const st = info(cur);
    check(st && st.isDirectory(), 'untrusted_helper_path');
    check(st.uid === uid || st.uid === 0, 'untrusted_helper_path');
    if ((st.mode & 0o022) !== 0) {
      check(st.uid === 0 && (st.mode & 0o1000) !== 0, 'untrusted_helper_path');
    }
    const up = dirname(cur);
    if (up === cur) break;
    cur = up;
  }
}

function checkTrustedDir(path: string) {
  const st = info(path);
  check(st?.isDirectory() && (st.uid === uid || st.uid === 0) && !(st.mode & 0o022), 'untrusted_helper_path');
}

function resolveDispatchHelper(home: string): string {
  const roots = [
    join(home, '.agents', 'skills', 'agent-dispatch'),
    join(home, '.gemini', 'config', 'skills', 'agent-dispatch'),
  ];
  for (const rootPath of roots) {
    const stRoot = info(rootPath);
    if (!stRoot) continue;
    // Validate intermediate directories between home and skill root
    let walk = dirname(rootPath);
    while (walk !== home && walk !== dirname(walk)) {
      checkTrustedDir(walk);
      walk = dirname(walk);
    }
    if (stRoot.isSymbolicLink()) {
      check(stRoot.uid === uid, 'untrusted_helper_path');
    } else {
      check(stRoot.isDirectory() && (stRoot.uid === uid || stRoot.uid === 0) && !(stRoot.mode & 0o022), 'untrusted_helper_path');
    }
    let realRoot: string;
    try { realRoot = realpathSync(rootPath); }
    catch { throw new ArchiveError('missing_dispatch_helper'); }
    checkTrustedAncestors(realRoot);
    checkTrustedDir(realRoot);
    const scriptsDir = join(realRoot, 'scripts');
    checkTrustedDir(scriptsDir);
    const scriptPath = join(scriptsDir, 'dispatch_tool.py');
    const stScript = info(scriptPath);
    check(
      stScript?.isFile() && stScript.uid === uid && stScript.nlink === 1 &&
        !(stScript.mode & 0o022) && realpathSync(scriptPath) === scriptPath,
      'untrusted_helper_path',
    );
    return scriptPath;
  }
  throw new ArchiveError('missing_dispatch_helper');
}

function resolveTrustedPython(): string {
  const fixed = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'];
  const pathDirs = (process.env.PATH || '').split(':').filter((d) => d && isAbsolute(d));
  const candidates = [...fixed, ...pathDirs.map((d) => join(d, 'python3'))];
  const tried = new Set<string>();
  for (const cand of candidates) {
    if (tried.has(cand)) continue;
    tried.add(cand);
    const st = info(cand);
    if (!st) continue;
    try {
      const dirSt = info(dirname(cand));
      if (!dirSt?.isDirectory() || (dirSt.uid !== uid && dirSt.uid !== 0) || (dirSt.mode & 0o022) !== 0) continue;
      const real = realpathSync(cand);
      const realSt = statSync(real);
      if (!realSt.isFile() || (realSt.uid !== uid && realSt.uid !== 0) || (realSt.mode & 0o022) !== 0) continue;
      checkTrustedAncestors(real);
      accessSync(real, constants.X_OK);
      return real;
    } catch {
      continue;
    }
  }
  throw new ArchiveError('missing_trusted_python');
}

function parseV1ReceiptStrict(
  rawBytes: Buffer,
  expected: { taskSlug: string; requestId: string; reviewer: string },
): 'approved' | 'changes_requested' | null {
  const body = utf8(rawBytes, 2 * MiB);
  check(!body.includes('\r'), 'invalid_receipt_envelope');
  const lines = body.split('\n');
  const inspectCount = Math.min(lines.length, 9);
  const headers: Record<string, string> = {};
  for (let i = 0; i < inspectCount; i++) {
    const line = lines[i];
    const m = dispatchHeaderLineRe.exec(line);
    check(m, 'invalid_receipt_envelope');
    const [, k, v] = m;
    check(v === v.trim() && !Object.hasOwn(headers, k) && dispatchHeaderSet.has(k), 'invalid_receipt_envelope');
    check(!embeddedCtrlFieldRe.test(v) && !/\s/.test(v), 'invalid_receipt_envelope');
    headers[k] = v;
  }
  check(lines.length >= 9, 'invalid_receipt_envelope');
  for (const k of dispatchHeaderKeys) check(Object.hasOwn(headers, k), 'invalid_receipt_envelope');
  if (lines.length > 9) check(lines[9] === '', 'invalid_receipt_envelope');
  check(headers.protocol === 'agent-dispatch/v1', 'invalid_receipt_envelope');
  check(headers.kind === 'receipt', 'invalid_receipt_envelope');
  check(dispatchSlugRe.test(headers.task_slug) && headers.task_slug === expected.taskSlug, 'invalid_receipt_envelope');
  check(dispatchReqIdRe.test(headers.request_id), 'invalid_receipt_envelope');
  check(headers.in_reply_to !== 'none' && headers.in_reply_to === expected.requestId, 'invalid_receipt_envelope');
  check(dispatchAgentIdRe.test(headers.from) && headers.from === expected.reviewer, 'invalid_receipt_envelope');
  check(dispatchAgentIdRe.test(headers.to) && headers.to !== headers.from, 'invalid_receipt_envelope');
  check(headers.mode === 'new' || headers.mode === 'followup', 'invalid_receipt_envelope');
  check(headers.reply_policy === 'no-reply', 'invalid_receipt_envelope');
  if (headers.from === 'grok' || headers.to === 'grok') {
    check(headers.request_id.length <= 20 && headers.in_reply_to.length <= 20, 'invalid_receipt_envelope');
  }
  let wireVerdict: 'approved' | 'changes_requested' | null = null;
  if (lines.length >= 11) {
    const vm = verdictLineRe.exec(lines[10]);
    if (vm) wireVerdict = vm[1] as 'approved' | 'changes_requested';
  }
  return wireVerdict;
}

function checkExternalVerdictConsistency(
  wireVerdict: 'approved' | 'changes_requested' | null,
  verdict: string | null,
  grade: string,
  preservation: string | null,
  trustedConfirmed: boolean,
) {
  if (verdict === 'pass') {
    check(preservation !== 'chat_copy_unverified', 'unverified_chat_copy_pass');
    check(wireVerdict === 'approved', 'verdict_proof_mismatch');
    check(grade === 'complete', 'incomplete_pass');
    check(trustedConfirmed === true, 'trusted_session_confirmation_required');
  } else if (wireVerdict === null) {
    check(verdict === null, 'verdict_proof_mismatch');
  }
}

function verifyExternalEvidence(
  rawProof: unknown,
  ctx: {
    home: string;
    id: string;
    phase: string;
    round: number;
    reviewer: string;
    target: string;
    session: string | null;
    proposalSha: string | null;
    requiredReviewers: string[];
    verdict: string | null;
    coverage: string;
    preservation: string;
    reportBytes?: Buffer;
    sourcePath?: string;
    isGit: boolean;
  },
): ExternalEvidence {
  check(rawProof != null, 'missing_dispatch_proof');
  const dp = object(rawProof);
  const mode = dp.mode == null ? 'ledger' : one(dp.mode, 'ledger manual_attested unverified_non_pass');

  if (mode === 'unverified_non_pass') {
    object(dp, 'mode reason');
    check(ctx.verdict !== 'pass', 'unverified_external_pass');
    check(ctx.verdict === null, 'unverified_external_verdict');
    check(ctx.preservation !== 'verbatim', 'unverified_non_pass_preservation');
    return { mode: 'unverified_non_pass', reason: text(dp.reason) };
  }

  check(ctx.preservation !== 'chat_copy_unverified', 'unverified_chat_copy_pass');

  if (mode === 'ledger') {
    object(
      dp,
      'mode ledger verify_receipt_json task_slug request_id original_receipt_file trusted_session_confirmed',
    );
    const ledgerPath = text(dp.ledger);
    const vrPath = text(dp.verify_receipt_json);
    check(isAbsolute(ledgerPath) && isAbsolute(vrPath), 'absolute_source_required');
    const taskSlug = token(dp.task_slug, dispatchSlugRe);
    const requestId = token(dp.request_id, dispatchReqIdRe);
    const trustedConfirmed = dp.trusted_session_confirmed == null ? false : bool(dp.trusted_session_confirmed);

    let bodyPath: string;
    if (ctx.preservation === 'verbatim') {
      check(dp.original_receipt_file == null, 'unexpected_original_receipt_file');
      check(typeof ctx.sourcePath === 'string' && ctx.reportBytes != null, 'report_source_mismatch');
      bodyPath = ctx.sourcePath;
    } else {
      const origPath = text(dp.original_receipt_file);
      check(isAbsolute(origPath), 'absolute_source_required');
      bodyPath = origPath;
    }

    const scriptPath = resolveDispatchHelper(ctx.home);
    const pythonBin = resolveTrustedPython();
    const res = spawnSync(
      pythonBin,
      [
        '-I', scriptPath, 'accepted-receipt',
        '--ledger', ledgerPath,
        '--verify-receipt-json', vrPath,
        '--body-file', bodyPath,
        '--expected-reviewer', ctx.reviewer,
        '--expected-task-slug', taskSlug,
        '--expected-request-id', requestId,
      ],
      {
        encoding: 'utf8',
        shell: false,
        timeout: 10_000,
        maxBuffer: 256 * 1024,
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: ctx.home },
      },
    );
    check(!res.error && !res.signal, 'dispatch_helper_failed');
    if (res.status === 3) throw new ArchiveError('ledger_busy');
    check(res.status === 0, 'dispatch_proof_rejected');

    let parsed: Json;
    try {
      check(typeof res.stdout === 'string' && res.stdout.trim(), 'dispatch_helper_bad_output');
      parsed = object(JSON.parse(res.stdout));
    } catch (err) {
      if (err instanceof ArchiveError) throw err;
      throw new ArchiveError('dispatch_helper_bad_output');
    }

    check(parsed.ok === true && parsed.proof_schema_version === 'accepted-receipt-v1', 'incompatible_proof_version');
    check(parsed.reviewer === ctx.reviewer && parsed.task_slug === taskSlug && parsed.request_id === requestId, 'dispatch_proof_mismatch');
    const sentMsgId = text(parsed.sent_message_id, 256);
    const sentSha = token(parsed.sent_body_sha256, sha);
    const accMsgId = text(parsed.accepted_message_id, 256);
    const accSha = token(parsed.accepted_body_sha256, sha);
    const vrSha = token(parsed.verify_receipt_sha256, sha);
    const wireVerdict = parseWireVerdict(parsed.review_verdict);
    const sourceTrust = one(parsed.source_trust, 'correlated_only source_verified') as 'correlated_only' | 'source_verified';
    const transportAuth = bool(parsed.transport_auth_passed);

    const rb = object(parsed.review_binding, 'review_id phase round target proposal_sha256 required_reviewers');
    check(rb.review_id === ctx.id, 'binding_review_id_mismatch');
    check(rb.phase === ctx.phase, 'binding_phase_mismatch');
    check(rb.round === ctx.round, 'binding_round_mismatch');
    check(rb.target === ctx.target, 'binding_target_mismatch');
    const expectedProposal = ctx.phase === 'proposal' ? ctx.proposalSha : 'none';
    check(rb.proposal_sha256 === expectedProposal, 'binding_proposal_mismatch');
    check(equal(requiredReviewers(rb.required_reviewers, ctx.reviewer), ctx.requiredReviewers), 'binding_reviewers_mismatch');

    check(
      ctx.session === taskSlug || ctx.session === `${taskSlug}:${accMsgId}`,
      'session_proof_mismatch',
    );
    if (ctx.preservation === 'verbatim') {
      check(ctx.reportBytes != null && digest(ctx.reportBytes) === accSha, 'verbatim_digest_mismatch');
    }
    checkExternalVerdictConsistency(wireVerdict, ctx.verdict, ctx.coverage, ctx.preservation, trustedConfirmed);

    return {
      mode: 'ledger',
      proof_schema_version: 'accepted-receipt-v1',
      task_slug: taskSlug,
      request_id: requestId,
      sent_message_id: sentMsgId,
      sent_body_sha256: sentSha,
      accepted_message_id: accMsgId,
      accepted_body_sha256: accSha,
      verify_receipt_sha256: vrSha,
      transport_round: transportRound(parsed.transport_round),
      wire_verdict: wireVerdict,
      source_trust: sourceTrust,
      transport_auth_passed: transportAuth,
      trusted_session_confirmed: trustedConfirmed,
    };
  }

  // Explicit manual_attested path (zero Python dependency)
  object(
    dp,
    'mode reason operator_confirmation task_slug request_id sent_message_id sent_body_sha256 ' +
      'accepted_message_id accepted_body_sha256 peer session target proposal_sha256 review_id phase round required_reviewers ' +
      'unique_match_verified clean_census_verified source_check_note wire_verdict ' +
      'has_review_binding version_locator_basis has_local_ledger original_receipt_file trusted_session_confirmed',
  );
  check(bool(dp.has_local_ledger) === false, 'manual_bypass_forbidden');
  check(bool(dp.unique_match_verified) === true && bool(dp.clean_census_verified) === true, 'incomplete_manual_attestation');
  const reason = text(dp.reason);
  const operatorConfirmation = text(dp.operator_confirmation);
  const taskSlug = token(dp.task_slug, dispatchSlugRe);
  const requestId = token(dp.request_id, dispatchReqIdRe);
  const sentMsgId = text(dp.sent_message_id, 256);
  const sentSha = token(dp.sent_body_sha256, sha);
  const accMsgId = text(dp.accepted_message_id, 256);
  const accSha = token(dp.accepted_body_sha256, sha);
  const peer = one(dp.peer, 'dot grok');
  const dpSession = text(dp.session, 256);
  const dpTarget = target(dp.target, ctx.isGit);
  const dpProposal = dp.proposal_sha256 == null ? null : token(dp.proposal_sha256, sha);
  const sourceCheckNote = text(dp.source_check_note);
  const wireVerdict = parseWireVerdict(dp.wire_verdict);
  const hasBinding = bool(dp.has_review_binding);
  const versionBasis = dp.version_locator_basis == null ? null : text(dp.version_locator_basis);
  const trustedConfirmed = dp.trusted_session_confirmed == null ? false : bool(dp.trusted_session_confirmed);
  check(hasBinding || versionBasis !== null, 'missing_version_locator_basis');

  check(dp.review_id === ctx.id && dp.phase === ctx.phase && dp.round === ctx.round &&
    equal(requiredReviewers(dp.required_reviewers, ctx.reviewer), ctx.requiredReviewers), 'manual_binding_mismatch');
  check(peer === ctx.reviewer, 'manual_peer_mismatch');
  check(dpSession === ctx.session && (dpSession === taskSlug || dpSession === `${taskSlug}:${accMsgId}`), 'session_proof_mismatch');
  check(dpTarget === ctx.target, 'manual_target_mismatch');
  check(dpProposal === (ctx.phase === 'proposal' ? ctx.proposalSha : null), 'manual_proposal_mismatch');

  let rawReceipt: Buffer;
  if (ctx.preservation === 'verbatim') {
    check(dp.original_receipt_file == null, 'unexpected_original_receipt_file');
    check(ctx.reportBytes != null, 'report_source_mismatch');
    rawReceipt = ctx.reportBytes;
  } else {
    rawReceipt = source(dp.original_receipt_file, 2 * MiB);
  }
  check(digest(rawReceipt) === accSha, 'receipt_digest_mismatch');
  const parsedWireVerdict = parseV1ReceiptStrict(rawReceipt, { taskSlug, requestId, reviewer: ctx.reviewer });
  check(parsedWireVerdict === wireVerdict, 'verdict_proof_mismatch');
  checkExternalVerdictConsistency(wireVerdict, ctx.verdict, ctx.coverage, ctx.preservation, trustedConfirmed);

  return {
    mode: 'manual_attested',
    reason,
    operator_confirmation: operatorConfirmation,
    task_slug: taskSlug,
    request_id: requestId,
    sent_message_id: sentMsgId,
    sent_body_sha256: sentSha,
    accepted_message_id: accMsgId,
    accepted_body_sha256: accSha,
    source_check_note: sourceCheckNote,
    wire_verdict: wireVerdict,
    has_review_binding: hasBinding,
    version_locator_basis: versionBasis,
    trusted_session_confirmed: trustedConfirmed,
  };
}

function checkReplayDispatchProof(rawProof: unknown, previous: Attempt, id: string) {
  const prevEvidence = previous.external_evidence;
  if (!prevEvidence) {
    check(rawProof == null, 'attempt_conflict');
    return;
  }
  if (rawProof == null) return;
  const dp = object(rawProof);
  const mode = dp.mode == null ? 'ledger' : one(dp.mode, 'ledger manual_attested unverified_non_pass');
  check(mode === prevEvidence.mode, 'attempt_conflict');
  if (prevEvidence.mode === 'unverified_non_pass') {
    object(dp, 'mode reason');
    check(text(dp.reason) === prevEvidence.reason, 'attempt_conflict');
    return;
  }
  if (prevEvidence.mode === 'ledger') {
    object(dp, 'mode ledger verify_receipt_json task_slug request_id original_receipt_file trusted_session_confirmed');
    check(token(dp.task_slug, dispatchSlugRe) === prevEvidence.task_slug, 'attempt_conflict');
    check(token(dp.request_id, dispatchReqIdRe) === prevEvidence.request_id, 'attempt_conflict');
    const tc = dp.trusted_session_confirmed == null ? false : bool(dp.trusted_session_confirmed);
    check(tc === prevEvidence.trusted_session_confirmed, 'attempt_conflict');
    return;
  }
  // manual_attested
  object(
    dp,
    'mode reason operator_confirmation task_slug request_id sent_message_id sent_body_sha256 ' +
      'accepted_message_id accepted_body_sha256 peer session target proposal_sha256 review_id phase round required_reviewers ' +
      'unique_match_verified clean_census_verified source_check_note wire_verdict ' +
      'has_review_binding version_locator_basis has_local_ledger original_receipt_file trusted_session_confirmed',
  );
  check(
    dp.peer === previous.reviewer && dp.session === previous.session && dp.target === previous.target &&
      (dp.proposal_sha256 ?? null) === previous.proposal_sha256 && dp.review_id === id &&
      dp.phase === previous.phase && dp.round === previous.round &&
      equal(dp.required_reviewers, previous.required_reviewers) &&
      text(dp.reason) === prevEvidence.reason &&
      text(dp.operator_confirmation) === prevEvidence.operator_confirmation &&
      token(dp.task_slug, dispatchSlugRe) === prevEvidence.task_slug &&
      token(dp.request_id, dispatchReqIdRe) === prevEvidence.request_id &&
      text(dp.sent_message_id, 256) === prevEvidence.sent_message_id &&
      token(dp.sent_body_sha256, sha) === prevEvidence.sent_body_sha256 &&
      text(dp.accepted_message_id, 256) === prevEvidence.accepted_message_id &&
      token(dp.accepted_body_sha256, sha) === prevEvidence.accepted_body_sha256 &&
      text(dp.source_check_note) === prevEvidence.source_check_note &&
      parseWireVerdict(dp.wire_verdict) === prevEvidence.wire_verdict &&
      bool(dp.has_review_binding) === prevEvidence.has_review_binding &&
      (dp.version_locator_basis == null ? null : text(dp.version_locator_basis)) === prevEvidence.version_locator_basis &&
      (dp.trusted_session_confirmed == null ? false : bool(dp.trusted_session_confirmed)) === prevEvidence.trusted_session_confirmed &&
      bool(dp.has_local_ledger) === false &&
      bool(dp.unique_match_verified) === true &&
      bool(dp.clean_census_verified) === true,
    'attempt_conflict',
  );
}

function counts(input: unknown, legacy = false) {
  const obj = object(input, legacy ? 'P0 P1 P2 P3 p0 p1 p2 p3 high medium low' : 'P0 P1 P2 P3');
  for (const n of Object.values(obj)) integer(n, 0);
  return obj;
}

function stem(a: { phase: string; round: number; attempt: number; reviewer: string }) {
  return [a.phase, 'r' + a.round, 'a' + a.attempt, a.reviewer].join('-');
}

function phase(value: unknown) {
  const p = token(value, phaseName);
  if (p.startsWith('batch')) integer(Number(p.match(/\d+/)![0]));
  return p;
}

function group(p: string) {
  return p === 'impl' || p === 'final' ? 'batch1' : p.replace(/^(batch\d+)-final$/, '$1');
}

function attempt(raw: Json, id: string, isGit: boolean) {
  const phaseId = phase(raw.phase);
  const reviewer = one(raw.reviewer, roles);
  const ref = {
    phase: phaseId, round: integer(raw.round), attempt: integer(raw.attempt),
    reviewer,
  };
  const prefix = 'evidence/' + id + '/' + stem(ref);
  const delivery = one(raw.delivery_status, deliveries);
  const ok = delivery === 'delivered';
  const preservation = ok ? one(raw.preservation, modes) : null;
  const hasReport = ok && preservation !== 'withheld';
  const verdict = raw.verdict == null ? null : one(raw.verdict, verdicts);
  const grade = ok ? one(raw.coverage, coverage) : 'failed';
  check(verdict !== 'pass' || grade === 'complete', 'incomplete_pass');
  check(ok || (raw.preservation == null && verdict === null && raw.findings_counts == null &&
    (raw.coverage == null || raw.coverage === 'failed')), 'invalid_missing_report');
  if (ok && preservation !== 'verbatim') text(raw.note);
  const proposal = raw.proposal_sha256 == null ? null : token(raw.proposal_sha256, sha);
  check(phaseId === 'proposal' || (proposal === null && raw.proposal_bytes == null), 'unexpected_proposal');
  check(phaseId !== 'proposal' || proposal !== null, 'missing_proposal_digest');
  const absent = ok ? 'not_applicable' : null;
  const row: {
    phase: string;
    round: number;
    attempt: number;
    reviewer: string;
    target: string;
    session: string | null;
    requested_model: string | null;
    reported_model: string | null;
    requested_effort: string | null;
    reported_effort: string | null;
    delivery_status: string;
    verdict: string | null;
    coverage: string;
    disposition: string | null;
    preservation: string | null;
    note: string | null;
    missing_reason: string | null;
    findings_counts: Json | null;
    evidence: string | null;
    bytes: number | string | null;
    sha256: string | null;
    proposal_ref: string | null;
    proposal_bytes: number | null;
    proposal_sha256: string | null;
    required_reviewers?: string[];
    external_evidence?: ExternalEvidence;
    receipt_sha256?: string;
    group_change?: GroupChange;
    worktree?: ReturnType<typeof worktreeEvidence>;
  } = {
    ...ref, target: attemptTarget(raw.target, isGit, phaseId, reviewer), session: brief(raw.session),
    requested_model: brief(raw.requested_model), reported_model: brief(raw.reported_model),
    requested_effort: brief(raw.requested_effort), reported_effort: brief(raw.reported_effort),
    delivery_status: delivery, verdict, coverage: grade, disposition: raw.disposition == null ? null : text(raw.disposition),
    preservation, note: raw.note == null ? null : text(raw.note),
    missing_reason: ok ? null : delivery === 'unexpected_git_state' ? 'git_anomaly' : 'no_report',
    findings_counts: ok ? counts(raw.findings_counts) : null,
    evidence: hasReport ? prefix + '.md' : absent,
    bytes: hasReport ? integer(raw.bytes) : absent,
    sha256: hasReport ? token(raw.sha256, sha) : absent,
    proposal_ref: raw.proposal_bytes == null ? null : prefix + '.proposal.md',
    proposal_bytes: raw.proposal_bytes == null ? null : integer(raw.proposal_bytes), proposal_sha256: proposal,
  };
  if (raw.receipt_sha256 !== undefined) row.receipt_sha256 = token(raw.receipt_sha256, sha);
  if (raw.required_reviewers !== undefined) {
    row.required_reviewers = requiredReviewers(raw.required_reviewers, reviewer);
  }
  if (raw.external_evidence !== undefined) {
    check(ok && externalRoles.has(reviewer), 'unexpected_external_evidence');
    row.external_evidence = parseExternalEvidence(raw.external_evidence);
    if (verdict === 'pass') {
      check(
        row.external_evidence.mode === 'ledger' || row.external_evidence.mode === 'manual_attested',
        'unverified_external_pass',
      );
      checkExternalVerdictConsistency(
        row.external_evidence.wire_verdict,
        verdict,
        grade,
        preservation,
        row.external_evidence.trusted_session_confirmed,
      );
    }
  }
  if (row.target.startsWith('wt:')) {
    check(!row.required_reviewers?.some(role => externalRoles.has(role)), 'external_worktree_review');
    row.worktree = worktreeEvidence(raw.worktree, row.target);
  } else check(raw.worktree === undefined, 'unexpected_worktree');
  if (raw.group_change !== undefined) {
    row.group_change = parseGroupChange(raw.group_change, isGit);
  }
  return row;
}
type Attempt = ReturnType<typeof attempt>;

type ReviewStatus = {
  phase: string;
  round: number;
  attempt: number;
  reviewer: string;
  delivery_status: string;
  verdict: string | null;
  coverage: string;
  preservation?: string | null;
  target?: string;
  proposal_sha256?: string | null;
  disposition?: string | null;
  required_reviewers?: string[];
  external_evidence?: ExternalEvidence;
  group_change?: GroupChange;
  group_change_disposed?: boolean;
};

type CheckOpts = {
  enforceNewExternalEvidence?: boolean;
  requireDispositionForProposal?: boolean;
  isGit?: boolean;
};

// A previously accepted reply may be replayed only at its original attempt.
// Otherwise an earlier approval can be renumbered to erase a later dissent.
function checkNewReceipt(rows: Attempt[], a: Attempt) {
  const proof = a.external_evidence;
  if (!proof || proof.mode === 'unverified_non_pass') return;
  for (const prev of rows) {
    const old = prev.external_evidence;
    if (!old || old.mode === 'unverified_non_pass' || prev.reviewer !== a.reviewer) continue;
    check(old.accepted_message_id !== proof.accepted_message_id, 'receipt_already_recorded');
    if (old.task_slug !== proof.task_slug) continue;
    check(old.request_id !== proof.request_id, 'request_already_recorded');
    if (prev.phase === a.phase && prev.round === a.round && old.mode === 'ledger' && proof.mode === 'ledger'
      && old.transport_round !== undefined) {
      check(proof.transport_round! > old.transport_round, 'stale_receipt_attempt');
    }
  }
}

function isExternalEvidenceVerified(a: ReviewStatus): boolean {
  if (a.preservation === 'chat_copy_unverified') return false;
  if (!externalRoles.has(a.reviewer)) return true;
  return a.external_evidence?.mode === 'ledger' || a.external_evidence?.mode === 'manual_attested';
}

function collectGitAnomalies(attempts: ReviewStatus[], strict = false): Map<string, string> {
  const anomalies = new Map<string, string>();
  for (const a of attempts) {
    const key = a.phase + '\0' + a.reviewer;
    if (a.delivery_status === 'unexpected_git_state') {
      anomalies.set(key, a.target ?? '*');
    } else if (a.delivery_status === 'delivered' && a.external_evidence?.mode !== 'unverified_non_pass'
      && (!strict || isExternalEvidenceVerified(a))) {
      const expectedTarget = anomalies.get(key);
      if (expectedTarget !== undefined && (expectedTarget === '*' || a.target === expectedTarget)) {
        anomalies.delete(key);
      }
    }
  }
  return anomalies;
}

function isRoundApproved(
  roundRows: ReviewStatus[],
  phaseId: string,
  hasSubsequentImplementation: boolean,
  opts: CheckOpts = {},
): boolean {
  if (roundRows.length === 0) return false;
  const groupDef = [...roundRows].reverse().find((r) => r.required_reviewers !== undefined)?.required_reviewers;
  if (!groupDef) {
    // Legacy round semantics
    const last = roundRows.at(-1)!;
    const decided =
      phaseId === 'proposal' &&
      last.verdict === 'needs_user_decision' &&
      hasSubsequentImplementation &&
      (!opts.requireDispositionForProposal || Boolean(last.disposition));
    if (!(last.delivery_status === 'delivered' && last.coverage === 'complete' && (last.verdict === 'pass' || decided))) {
      return false;
    }
    if (opts.enforceNewExternalEvidence && !isExternalEvidenceVerified(last)) {
      return false;
    }
    return true;
  }
  const latestByReviewer = new Map<string, ReviewStatus>();
  for (const r of roundRows) latestByReviewer.set(r.reviewer, r);
  const expectedTarget = roundRows[0].target;
  for (const member of groupDef) {
    const row = latestByReviewer.get(member);
    if (!row) return false;
    if (expectedTarget !== undefined && row.target !== expectedTarget) return false;
    const decided =
      phaseId === 'proposal' &&
      row.verdict === 'needs_user_decision' &&
      hasSubsequentImplementation &&
      (!opts.requireDispositionForProposal || Boolean(row.disposition));
    if (!(row.delivery_status === 'delivered' && row.coverage === 'complete' && (row.verdict === 'pass' || decided))) {
      return false;
    }
    if (opts.enforceNewExternalEvidence && !isExternalEvidenceVerified(row)) {
      return false;
    }
  }
  return true;
}

function effectiveRoundMembers(roundRows: ReviewStatus[]): string[] {
  const explicit = [...roundRows].reverse().find((r) => r.required_reviewers !== undefined)?.required_reviewers;
  if (explicit) return explicit;
  return [...new Set(roundRows.map((r) => r.reviewer))].sort();
}

function next(rows: ReviewStatus[], a: ReviewStatus, opts: CheckOpts = {}) {
  // Once the writer has upgraded, later rows cannot revert to legacy voting.
  if (!a.required_reviewers) {
    check(!rows.at(-1)?.required_reviewers && !a.group_change_disposed && !a.group_change, 'invalid_required_reviewers');
  }
  const bucket = group(a.phase);
  const bucketRows = rows.filter((r) => group(r.phase) === bucket);
  const last = bucketRows.at(-1);
  check(a.round <= (bucket.startsWith('batch') ? 5 : 3), 'round_limit');
  if (last && bucket === 'batch1') {
    check(last.phase.startsWith('batch') === a.phase.startsWith('batch'), 'batch_alias');
  }
  if (last && a.round === last.round) {
    check(a.phase === last.phase && a.attempt === last.attempt + 1, 'attempt_sequence');
    check(a.target === last.target && a.proposal_sha256 === last.proposal_sha256, 'changed_attempt_target');
    check(a.group_change === undefined && a.group_change_disposed !== true, 'unexpected_group_change');
    if (last.required_reviewers !== undefined) {
      check(equal(a.required_reviewers, last.required_reviewers), 'changed_required_reviewers');
    } else if (a.required_reviewers !== undefined) {
      const existingMembers = effectiveRoundMembers(bucketRows.filter((r) => r.round === last.round));
      check(existingMembers.every((m) => a.required_reviewers!.includes(m)), 'changed_required_reviewers');
    }
  } else {
    check(a.round === (last?.round ?? 0) + 1 && a.attempt === 1, 'round_sequence');
    // Unresolved git anomaly in this bucket forbids advancing to a new round or entering final
    if (last && a.required_reviewers !== undefined) {
      const bucketAnomalies = collectGitAnomalies(bucketRows, opts.enforceNewExternalEvidence);
      check(bucketAnomalies.size === 0, 'git_anomaly_pending');
    }
    if (last && a.phase === last.phase) {
      // Cross-round group reduction / replacement guard within the same phase
      const prevRoundRows = bucketRows.filter((r) => r.round === last.round);
      const prevMembers = effectiveRoundMembers(prevRoundRows);
      if (a.required_reviewers !== undefined) {
        const removed = prevMembers.filter((m) => !a.required_reviewers!.includes(m));
        if (removed.length > 0) {
          if (a.group_change !== undefined) {
            const gc = a.group_change;
            for (const m of removed) {
              check(typeof gc.dispositions[m] === 'string' && gc.dispositions[m].trim().length > 0, 'missing_removed_disposition');
            }
            if (gc.kind === 'relay_handoff') {
              check(prevMembers.length === 1 && a.required_reviewers.length === 1, 'relay_handoff_single_reviewer_only');
              check(gc.previous_target === last.target && gc.new_target === a.target, 'relay_handoff_target_mismatch');
              if (opts.isGit) {
                check(gc.new_target !== gc.previous_target, 'relay_handoff_requires_new_target');
              }
            }
          } else {
            check(a.group_change_disposed === true, 'reviewer_group_reduced');
          }
        } else {
          check(a.group_change === undefined && a.group_change_disposed !== true, 'unexpected_group_change');
        }
      }
    } else {
      check(a.group_change === undefined && a.group_change_disposed !== true, 'unexpected_group_change');
    }
    if (bucket.startsWith('batch')) {
      const isFinal = a.phase.endsWith('final');
      check(last ? !last.phase.endsWith('final') || isFinal : !isFinal, 'phase_sequence');
      // Once a batch enters final review it cannot go back to finish implementation review.
      if (isFinal && last && !last.phase.endsWith('final')) {
        const latestImplRoundRows = bucketRows.filter((r) => r.phase === last.phase && r.round === last.round);
        if (opts.enforceNewExternalEvidence) {
          const groupDef = effectiveRoundMembers(latestImplRoundRows);
          const latestByRev = new Map(latestImplRoundRows.map((r) => [r.reviewer, r]));
          for (const m of groupDef) {
            const r = latestByRev.get(m);
            if (r && r.verdict === 'pass' && externalRoles.has(r.reviewer) && !isExternalEvidenceVerified(r)) {
              throw new ArchiveError('legacy_external_pass_unverified');
            }
          }
        }
        check(
          isRoundApproved(latestImplRoundRows, last.phase, false, opts),
          'implementation_not_approved',
        );
      }
    }
  }
}

function source(path: unknown, limit: number) {
  const file = text(path);
  check(isAbsolute(file), 'absolute_source_required');
  const data = read(file, limit, true);
  utf8(data, limit);
  return data;
}

const recordAllowedKeys =
  'phase round attempt reviewer target session requested_model reported_model requested_effort ' +
  'reported_effort delivery_status coverage verdict disposition preservation note findings_counts ' +
  'source proposal_source proposal_sha256 required_reviewers group_change dispatch_proof worktree receipt_sha256';

function ingestNew(input: Json, p: Project, id: string) {
  object(input, recordAllowedKeys);
  const { source: file, proposal_source: plan, dispatch_proof: rawProof, ...raw } = input;
  const wantsFile = raw.delivery_status === 'delivered' && one(raw.preservation, modes) !== 'withheld';
  check(wantsFile === (file != null), 'report_source_mismatch');
  check(plan == null || raw.phase === 'proposal', 'unexpected_proposal_source');
  const report = wantsFile ? source(file, 2 * MiB) : undefined;
  const proposal = plan == null ? undefined : source(plan, 128 * 1024);
  if (proposal) {
    const hash = digest(proposal);
    check(raw.proposal_sha256 == null || raw.proposal_sha256 === hash, 'proposal_digest_mismatch');
    raw.proposal_sha256 = hash;
  }

  const phaseId = phase(raw.phase);
  const roundNum = integer(raw.round);
  const reviewer = one(raw.reviewer, roles);
  const targetVal = attemptTarget(raw.target, p.git, phaseId, reviewer);
  const delivery = one(raw.delivery_status, deliveries);
  const reqRevs = raw.required_reviewers === undefined ? [reviewer] : requiredReviewers(raw.required_reviewers, reviewer);
  raw.required_reviewers = reqRevs;

  const proposalHash = raw.proposal_sha256 == null ? null : token(raw.proposal_sha256, sha);
  if (delivery === 'delivered' && externalRoles.has(reviewer)) {
    const preservation = one(raw.preservation, modes);
    const verdict = raw.verdict == null ? null : one(raw.verdict, verdicts);
    const grade = one(raw.coverage, coverage);
    const proof = verifyExternalEvidence(rawProof, {
      home: p.home,
      id,
      phase: phaseId,
      round: roundNum,
      reviewer,
      target: targetVal,
      session: brief(raw.session),
      proposalSha: proposalHash,
      requiredReviewers: reqRevs,
      verdict,
      coverage: grade,
      preservation,
      reportBytes: report,
      sourcePath: typeof file === 'string' ? file : undefined,
      isGit: p.git,
    });
    if (preservation === 'redacted' && proof.mode !== 'unverified_non_pass') {
      check(report && digest(report) !== proof.accepted_body_sha256, 'unredacted_receipt');
    }
    raw.external_evidence = proof;
  } else {
    check(rawProof == null, 'unexpected_dispatch_proof');
  }

  const row = attempt(
    { ...raw, bytes: report?.length, sha256: report && digest(report), proposal_bytes: proposal?.length },
    id,
    p.git,
  );
  return { row, report, proposal };
}

function ingestReplay(input: Json, previous: Attempt, id: string, isGit: boolean) {
  object(input, recordAllowedKeys);
  const { source: file, proposal_source: plan, dispatch_proof: rawProof, ...raw } = input;
  const wantsFile = raw.delivery_status === 'delivered' && one(raw.preservation, modes) !== 'withheld';
  check(wantsFile === (file != null), 'report_source_mismatch');
  check(plan == null || raw.phase === 'proposal', 'unexpected_proposal_source');
  const report = wantsFile ? source(file, 2 * MiB) : undefined;
  const proposal = plan == null ? undefined : source(plan, 128 * 1024);
  if (proposal) {
    const hash = digest(proposal);
    check(raw.proposal_sha256 == null || raw.proposal_sha256 === hash, 'proposal_digest_mismatch');
    raw.proposal_sha256 = hash;
  }

  // Never call helper or touch ephemeral proof files on exact attempt replay/backfill.
  checkReplayDispatchProof(rawProof, previous, id);
  if (previous.external_evidence !== undefined) {
    raw.external_evidence = previous.external_evidence;
  }
  const reviewer = one(raw.reviewer, roles);
  if (previous.required_reviewers !== undefined) {
    raw.required_reviewers =
      raw.required_reviewers === undefined ? [reviewer] : requiredReviewers(raw.required_reviewers, reviewer);
  } else {
    check(raw.required_reviewers === undefined, 'attempt_conflict');
  }

  const row = attempt(
    { ...raw, bytes: report?.length, sha256: report && digest(report), proposal_bytes: proposal?.length },
    id,
    isGit,
  );
  return { row, report, proposal };
}

function checkReview<T extends ReviewStatus>(attempts: T[], pass: boolean, opts: CheckOpts = {}) {
  const latestRoundByPhase = new Map<string, T[]>();
  for (const a of attempts) {
    const prev = latestRoundByPhase.get(a.phase);
    if (!prev || a.round !== prev[0].round) {
      latestRoundByPhase.set(a.phase, [a]);
    } else {
      prev.push(a);
    }
  }
  const last = attempts.at(-1)!;
  if (!opts.enforceNewExternalEvidence && attempts.every((a) => a.required_reviewers === undefined)) {
    // Pre-group archives cleared anomalies by phase. Preserve readback and exact replay only.
    const pending = new Set<string>();
    for (const a of attempts) {
      if (a.delivery_status === 'unexpected_git_state') pending.add(a.phase);
      if (a.delivery_status === 'delivered') pending.delete(a.phase);
    }
    check(pending.size === 0, 'git_anomaly_pending');
  } else {
    check(collectGitAnomalies(attempts, opts.enforceNewExternalEvidence).size === 0, 'git_anomaly_pending');
  }
  if (pass) {
    for (const [phaseId, roundRows] of latestRoundByPhase.entries()) {
      if (opts.enforceNewExternalEvidence) {
        const groupDef = effectiveRoundMembers(roundRows);
        const latestByRev = new Map(roundRows.map((r) => [r.reviewer, r]));
        for (const m of groupDef) {
          const r = latestByRev.get(m);
          if (r && r.verdict === 'pass' && externalRoles.has(r.reviewer) && !isExternalEvidenceVerified(r)) {
            throw new ArchiveError('legacy_external_pass_unverified');
          }
        }
      }
      // Preserve pre-group readback. New decisions need an implementation after the latest proposal.
      const subsequentImpl = phaseId === 'proposal' && (
        !opts.enforceNewExternalEvidence && attempts.every((a) => !a.required_reviewers)
          ? last.phase !== 'proposal'
          : attempts.slice(attempts.lastIndexOf(roundRows.at(-1)!) + 1)
            .some((a) => a.phase === 'impl' || /^batch[1-9]\d*$/.test(a.phase))
      );
      check(isRoundApproved(roundRows, phaseId, subsequentImpl, opts), 'unreviewed_target');
    }
    check(last.phase !== 'proposal' || latestRoundByPhase.size === 1, 'stale_final_target');
    check(!latestRoundByPhase.has('combined-final') || last.phase === 'combined-final', 'stale_combined_review');
  }
  return latestRoundByPhase;
}

function publication(input: unknown, attempts: Attempt[], git: boolean, opts: CheckOpts = {}) {
  const raw = object(input, 'task author body final_target required_targets final_verdict final_coverage in_repo in_repo_record');
  const verdict = raw.final_verdict === null ? null : one(raw.final_verdict, verdicts);
  const grade = one(raw.final_coverage, coverage);
  check(attempts.length, 'empty_review');
  const last = attempts.at(-1)!;
  const end = attemptTarget(raw.final_target, git, last.phase, last.reviewer);
  if (end.startsWith('wt:')) check(end === last.target, 'stale_final_target');
  const required = object(raw.required_targets);
  for (const [k, v] of Object.entries(required)) {
    phase(k);
    if (typeof v === 'string' && v.startsWith('wt:')) {
      check(attempts.some(a => a.phase === k && a.target === v), 'unreviewed_target');
    } else target(v, git);
  }
  const latestRounds = checkReview(attempts, verdict === 'pass', { ...opts, requireDispositionForProposal: true });
  if (verdict === 'pass') {
    check(grade === 'complete' && latestRounds.size === Object.keys(required).length, 'incomplete_review');
    for (const [phaseId, roundRows] of latestRounds.entries()) {
      // Every attempt in the latest round shares the same target.
      check(roundRows.every((a) => required[phaseId] === a.target), 'unreviewed_target');
    }
    check(attempts.at(-1)!.target === end, 'stale_final_target');
  }
  const inRepo = one(raw.in_repo ?? 'not_applicable', 'not_applicable pending archived');
  const record = raw.in_repo_record == null ? null : text(raw.in_repo_record);
  check(inRepo === 'not_applicable' ? !record : inRepo === 'pending' || record, 'missing_repository_record');
  if (record) check(!isAbsolute(record) && !record.includes('\\') && !/[\r\n:]/.test(record) &&
    record.split('/').every((s) => s && s !== '.' && s !== '..'), 'invalid_repository_record');
  return {
    task: text(raw.task, 512), author: one(raw.author, authors), body: text(raw.body, 128 * 1024),
    final_target: end, required_targets: required, final_verdict: verdict, final_coverage: grade,
    in_repo: inRepo, in_repo_record: record,
  };
}
type State = {
  strict?: ReturnType<typeof deliverySpec>;
  version: 1; identity: string; review_id: string; summary_id: string;
  attempts: Attempt[]; publication: ReturnType<typeof publication> | null;
};

function loadState(raw: Json, p: Project, id: string): State {
  check(raw.version === 1 && raw.identity === p.identity && raw.review_id === id, 'foreign_or_legacy_task');
  const sid = token(raw.summary_id, summaryId);
  check(sid.slice(0, 10) === id.slice(0, 10), 'mismatched_date');
  const reservation = parseFile(join(p.summaries, '.' + sid + '.reserved'));
  check(equal(reservation, { review_id: id, summary_id: sid }), 'wrong_reservation');
  check(Array.isArray(raw.attempts), 'invalid_attempts');
  const rows: Attempt[] = [];
  for (const item of raw.attempts) {
    const a = attempt(object(item), id, p.git);
    next(rows, a, { enforceNewExternalEvidence: false, isGit: p.git });
    rows.push(a);
  }
  const result: State = {
    version: 1, identity: p.identity, review_id: id, summary_id: sid, ...(raw.strict !== undefined && { strict: deliverySpec(raw.strict) }), attempts: rows,
    publication: raw.publication === null ? null : publication(raw.publication, rows, p.git, { enforceNewExternalEvidence: false }),
  };
  check(equal(result, raw), 'invalid_snapshot');
  strictDecision(result);
  return result;
}

function pending(summary_id: string) {
  return { summary_id, archive_status: { external: 'pending' } };
}

function checkSummary(raw: Json, sid: string, workspaceId: string) {
  if (equal(raw, pending(sid))) return 'pending';
  object(raw, 'summary_id date workspace_id project_tag task_category author final_verdict final_coverage archive_status rounds quality_notes');
  check(raw.summary_id === sid && raw.date === sid.slice(0, 10) && raw.workspace_id === workspaceId,
    'foreign_summary');
  const archive = object(raw.archive_status, 'external in_repo');
  check(archive.external === 'archived', 'invalid_archive_status');
  one(archive.in_repo, 'not_applicable pending archived');
  one(raw.author, authors);
  const legacyVerdict = (v: unknown) => v === 'fixed_and_approved' || v === 'changes_requested';
  const legacy = raw.task_category !== 'review' || raw.project_tag !== 'generic' ||
    legacyVerdict(raw.final_verdict) ||
    (Array.isArray(raw.quality_notes) && raw.quality_notes.some((n) => n !== 'coverage_limited')) ||
    (Array.isArray(raw.rounds) && raw.rounds.some((v) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      const r = v as Json;
      return !Object.hasOwn(r, 'attempt') || legacyVerdict(r.verdict) ||
        (r.findings_counts && typeof r.findings_counts === 'object' && !Array.isArray(r.findings_counts) &&
          Object.keys(r.findings_counts).some((k) => !['P0', 'P1', 'P2', 'P3'].includes(k))) ||
        (Array.isArray(r.issue_tags) && r.issue_tags.some((t) => !['no_report', 'git_anomaly', 'evidence_withheld'].includes(t)));
    }));
  const label = /^[a-z0-9_-]{1,128}$/;
  if (legacy) {
    token(raw.task_category, label);
    token(raw.project_tag, label);
  } else check(raw.project_tag === 'generic', 'invalid_project_tag');
  const choices = legacy ? verdicts + ' fixed_and_approved changes_requested' : verdicts;
  if (raw.final_verdict !== null) one(raw.final_verdict, choices);
  one(raw.final_coverage, coverage);
  check(legacy || raw.final_verdict !== 'pass' || raw.final_coverage === 'complete', 'incomplete_pass');
  check(Array.isArray(raw.quality_notes) && Array.isArray(raw.rounds) && raw.rounds.length, 'invalid_summary');
  for (const note of raw.quality_notes) legacy ? token(note, label) : one(note, 'coverage_limited');
  const seen = new Map<string, number>();
  const rows: ReviewStatus[] = [];
  for (const value of raw.rounds) {
    const r = object(
      value,
      'phase round attempt reviewer delivery_status verdict coverage preservation findings_counts issue_tags required_reviewers group_change_disposed',
    );
    const stage = phase(r.phase);
    const number = integer(r.round);
    check(number <= (stage === 'proposal' || stage === 'combined-final' ? 3 : 5), 'round_limit');
    const key = stage + '/' + number;
    const earlier = seen.get(key);
    if (legacy && !Object.hasOwn(r, 'attempt')) {
      check(earlier === undefined, 'ambiguous_legacy_attempt');
      seen.set(key, -1);
    } else {
      const n = integer(r.attempt);
      check(n === (earlier ?? 0) + 1, 'ambiguous_attempt');
      seen.set(key, n);
    }
    const reviewer = one(r.reviewer, roles);
    const grade = one(r.coverage, coverage);
    const delivery = one(r.delivery_status, deliveries);
    const verdict = r.verdict === null ? null : one(r.verdict, choices);
    if (delivery === 'delivered') {
      one(r.preservation, modes);
      counts(r.findings_counts, legacy);
      check(legacy || r.verdict !== 'pass' || r.coverage === 'complete', 'incomplete_pass');
    } else {
      check(r.coverage === 'failed' && r.verdict === null && r.preservation === null &&
        r.findings_counts === null, 'invalid_failed_attempt');
    }
    check(Array.isArray(r.issue_tags), 'invalid_tags');
    for (const tag of r.issue_tags) legacy ? token(tag, label) : one(tag, 'no_report git_anomaly evidence_withheld');
    let reqRevs: string[] | undefined;
    if (r.required_reviewers !== undefined) {
      reqRevs = requiredReviewers(r.required_reviewers, reviewer);
    }
    let gcDisposed: boolean | undefined;
    if (r.group_change_disposed !== undefined) {
      check(r.group_change_disposed === true, 'invalid_group_change');
      gcDisposed = true;
    }
    if (!legacy) {
      const row: ReviewStatus = {
        phase: stage,
        round: number,
        attempt: integer(r.attempt),
        reviewer,
        coverage: grade,
        delivery_status: delivery,
        verdict,
      };
      if (reqRevs !== undefined) row.required_reviewers = reqRevs;
      if (gcDisposed !== undefined) row.group_change_disposed = gcDisposed;
      next(rows, row);
      rows.push(row);
    }
  }
  if (!legacy) checkReview(rows, raw.final_verdict === 'pass');
  // Legacy syntax is diagnostic only. Never promote old free-form labels to v1 output.
  return legacy ? 'legacy' : 'archived';
}

function header(state: State) {
  return '---\nreview_id: ' + JSON.stringify(state.review_id) + '\nsummary_id: ' + JSON.stringify(state.summary_id) + '\n';
}

function render(s: State, p: Project) {
  const pub = s.publication!;
  const common = {
    date: s.review_id.slice(0, 10), workspace_id: p.id, author: pub.author,
    final_verdict: pub.final_verdict, final_coverage: pub.final_coverage,
    archive_status: { external: 'archived', in_repo: pub.in_repo },
  };
  const summary = {
    summary_id: s.summary_id, ...common, project_tag: 'generic', task_category: 'review',
    rounds: s.attempts.map((a) => {
      const projected: Json = {
        phase: a.phase, round: a.round, attempt: a.attempt, reviewer: a.reviewer, delivery_status: a.delivery_status,
        verdict: a.verdict, coverage: a.coverage, preservation: a.preservation, findings_counts: a.findings_counts,
        issue_tags: a.missing_reason ? [a.missing_reason] : a.preservation === 'withheld' ? ['evidence_withheld'] : [],
      };
      if (a.required_reviewers !== undefined) projected.required_reviewers = a.required_reviewers;
      if (a.group_change !== undefined) projected.group_change_disposed = true;
      return projected;
    }),
    quality_notes: pub.final_coverage === 'limited' ? ['coverage_limited'] : [],
  };
  check(checkSummary(summary, s.summary_id, p.id) === 'archived', 'invalid_projection');
  const fields = {
    ...common, ...(s.strict && { strict: s.strict }), project: basename(p.dir), task: pub.task, in_repo_record: pub.in_repo_record,
    final_target: pub.final_target, required_targets: pub.required_targets, rounds: s.attempts,
  };
  const details = s.attempts.map((a) => {
    const links = ['[元数据](evidence/' + s.review_id + '/' + stem(a) + '.meta.json)'];
    if (typeof a.bytes === 'number') links.push('[报告](' + a.evidence + ')');
    if (a.proposal_ref) links.push('[方案](' + a.proposal_ref + ')');
    return '- ' + stem(a) + ' · ' + a.delivery_status + ' · ' + (a.verdict ?? '未裁定') +
      ' · ' + links.join(' · ') + (a.disposition ? '\n  ' + a.disposition : '');
  });
  const main = header(s) + Object.entries(fields).map(([k, v]) => k + ': ' + JSON.stringify(v)).join('\n') +
    '\n---\n\n# ' + pub.task + '\n\n' + pub.body + '\n\n## 审查记录\n\n' + details.join('\n') + '\n';
  return { main, summary: json(summary) };
}

// A replay may fill a missing file only with a matching, explicitly re-supplied source.
// Neither an existing file nor the presence of a state row alone proves completion.
function evidence(dir: string, s: State, supply?: { row: Attempt; report?: Buffer; proposal?: Buffer }) {
  const expected = new Set(['state.json', '.write.lock']);
  if (s.strict && info(join(dir, 'receipts'))) {
    directory(join(dir, 'receipts'));
    expected.add('receipts');
  }
  const missing = new Map<string, Buffer>();
  function piece(name: string, bytes: number, hash: string, data?: Buffer) {
    expected.add(name);
    const path = join(dir, name);
    if (info(path)) {
      const content = read(path);
      check(content.length === bytes && digest(content) === hash, 'evidence_mismatch');
    } else {
      check(data && data.length === bytes && digest(data) === hash, 'replay_record_required');
      missing.set(path, data);
    }
  }
  for (const [index, a] of s.attempts.entries()) {
    const name = stem(a);
    const same = supply && equal(supply.row, a);
    if (typeof a.bytes === 'number') piece(name + '.md', a.bytes, a.sha256!, same ? supply.report : undefined);
    if (s.strict && a.phase.endsWith('final') && a.verdict === 'pass' && !a.phase.startsWith('batch')) {
      check(a.receipt_sha256, 'strict_receipt_required');
    }
    if (a.receipt_sha256) {
      const full = join(dir, name + '.md');
      verifyReceipt(dir, s, a, index, missing.get(full) ?? read(full, 2 * MiB));
    }
    if (a.proposal_bytes) {
      piece(name + '.proposal.md', a.proposal_bytes, a.proposal_sha256!, same ? supply.proposal : undefined);
    }
    const metadata = Buffer.from(json({
      review_id: s.review_id, summary_id: s.summary_id, ...a,
      idempotency_key: [a.phase, a.round, a.attempt, a.session],
    }));
    piece(name + '.meta.json', metadata.length, digest(metadata), same ? metadata : undefined);
  }
  for (const name of readdirSync(dir)) {
    check(expected.has(name) || /^\.tmp\.[0-9a-f]{12}$/.test(name), 'unexpected_task_file');
  }
  return missing;
}

function task(p: Project, id: string, command: string, input: Json) {
  const dir = directory(join(directory(join(p.dir, 'evidence')), id));
  const file = join(dir, 'state.json');
  const lock = join(dir, '.write.lock');
  const main = join(p.dir, id + '.md');

  function execute() {
    let s = loadState(parseFile(file), p, id);
    const summary = join(p.summaries, s.summary_id + '.json');
    function result(status: string) {
      return { status, review_id: id, summary_id: s.summary_id, fingerprint: digest(json(s)),
        attempts: s.attempts.length, main, summary };
    }
    function invalidate() {
      if (!info(summary)) return;
      const current = parseFile(summary);
      check(current.summary_id === s.summary_id, 'foreign_summary');
      const marker = pending(s.summary_id);
      if (!equal(current, marker)) put(summary, json(marker), true);
    }
    // A pending summary alone cannot tell recover whether state.json still holds the old pass.
    // Bind the prepared replacement to both versions. Its rename also consumes it atomically.
    function preparedName(next: State) {
      return '.next.' + digest(json(s) + json(next));
    }
    function promote(name: string, next: State) {
      invalidate();
      renameSync(join(dir, name), file);
      check(read(file).equals(Buffer.from(json(next))), 'readback_failed');
      s = next;
    }
    function save(next: State) {
      if (s.publication) {
        const name = preparedName(next);
        put(join(dir, name), json(next));
        promote(name, next);
      } else {
        invalidate();
        put(file, json(next), true);
        s = next;
      }
    }
    function consistent() {
      if (info(main)) check(read(main).toString().startsWith(header(s)), 'foreign_main');
      if (info(summary)) check(parseFile(summary).summary_id === s.summary_id, 'foreign_summary');
      if (!s.publication) return false;
      const out = render(s, p);
      return !!info(main) && !!info(summary) && read(main).equals(Buffer.from(out.main)) &&
        read(summary).equals(Buffer.from(out.summary));
    }
    function publish() {
      invalidate();
      const out = render(s, p);
      put(main, out.main, !!info(main));
      put(summary, out.summary, !!info(summary));
      check(consistent(), 'incomplete_publication');
      return result('archived');
    }

    const prepared = readdirSync(dir).filter((name) => name.startsWith('.next.'));
    if (prepared.length && command !== 'recover') {
      throw new ArchiveError(command === 'verify' ? 'recover_required' : 'recover_first', result('incomplete'));
    }
    if (command === 'recover') {
      try {
        if (prepared.length) {
          check(prepared.length === 1 && s.publication, 'invalid_prepared_state');
          const name = prepared[0];
          const data = read(join(dir, name));
          const next = loadState(object(JSON.parse(utf8(data, 16 * MiB))), p, id);
          check(equal(next.strict, s.strict) && next.summary_id === s.summary_id && name === preparedName(next) && data.equals(Buffer.from(json(next))) &&
            equal(next.attempts.slice(0, s.attempts.length), s.attempts) &&
            next.attempts.length === s.attempts.length + (next.publication ? 0 : 1), 'invalid_prepared_state');
          consistent(); // Validate ownership of existing outputs before resuming the replacement.
          promote(name, next);
        }
        evidence(dir, s);
        if (consistent()) return result('archived');
      } catch (error) { invalidate(); throw error; }
      if (s.publication) return publish();
      invalidate();
      return result('unpublished');
    }

    const ready = consistent();
    if (command === 'record') {
      // Check exact replay/backfill BEFORE running ingest that accesses ephemeral external proof files.
      object(input, recordAllowedKeys);
      const reqPhase = phase(input.phase);
      const reqRound = integer(input.round);
      const reqAttempt = integer(input.attempt);
      const previous = s.attempts.find((r) => r.phase === reqPhase && r.round === reqRound && r.attempt === reqAttempt);
      if (previous) {
        const supply = ingestReplay(input, previous, id, p.git);
        check(equal(previous, supply.row), 'attempt_conflict');
        if (!s.publication) invalidate();
        const missing = evidence(dir, s, supply);
        if (missing.size) invalidate();
        for (const [path, data] of missing) put(path, data);
        evidence(dir, s);
        if (!s.publication) return result('recorded');
        return result(ready && !missing.size ? 'archived' : 'recover_required');
      }
      const supply = ingestNew(input, p, id);
      const a = supply.row;
      if (a.preservation === 'chat_copy_unverified') {
        check(a.verdict !== 'pass', 'unverified_chat_copy_pass');
        check(a.verdict === null, 'unverified_chat_copy_verdict');
      }
      checkNewReceipt(s.attempts, a);
      next(s.attempts, a, { enforceNewExternalEvidence: true, isGit: p.git });
      check(!s.publication || ready, 'recover_first');
      evidence(dir, s);
      const updated = { ...s, attempts: [...s.attempts, a], publication: null };
      const missing = evidence(dir, updated, supply);
      save(updated);
      for (const [path, data] of missing) put(path, data);
      evidence(dir, s);
      return result('recorded');
    }
    evidence(dir, s);
    if (command === 'verify' || command === 'gate') {
      if (command === 'gate') {
        check(ready && s.strict && s.publication?.final_verdict === 'pass', 'strict_approval_required');
        check(actualCommit(input.target) === s.publication.final_target, 'unreviewed_release');
      }
      unlocked(lock);
      check(equal(parseFile(file), s), 'concurrent_update');
      if (!ready) throw new ArchiveError(s.publication ? 'recover_required' : 'unpublished', result('incomplete'));
      return command === 'gate' ? { status: 'approved', review_id: id, target: s.publication!.final_target } : result('archived');
    }
    const { fingerprint, ...request } = input;
    check(fingerprint === digest(json(s)), 'stale_snapshot');
    check(!s.publication || ready, 'recover_first');
    const replayIntent = s.publication ? publication(request, s.attempts, p.git, { enforceNewExternalEvidence: false }) : null;
    if (ready && replayIntent && equal(s.publication, replayIntent)) return result('archived');
    const intent = publication(request, s.attempts, p.git, { enforceNewExternalEvidence: true });
    const nextState = { ...s, publication: intent };
    strictDecision(nextState);
    render(nextState, p);
    save(nextState);
    return publish();
  }
  if (command === 'verify' || command === 'gate') { unlocked(lock); return execute(); }
  return locked(lock, execute);
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') {
    return { usage: ['init <slug>', 'init-strict <slug> < scope.json', 'record <review_id> < attempt.json', 'publish <review_id> < publication.json',
      'recover <review_id>', 'verify <review_id>', 'verify-summary <summary_id>'] };
  }
  if (args[0] === 'gate') {
    check(args.length === 5 && args[1] === '--delivery' && args[3] === '--target', 'gate_usage');
    return task(project(false), token(args[2], reviewId), 'gate', { target: args[4] });
  }
  check(args.length === 2, 'usage_see_help');
  const command = one(args[0], 'init init-strict record publish verify recover verify-summary');
  if (command === 'init' || command === 'init-strict') {
    const name = token(args[1], new RegExp('^' + slug + '$'));
    return initialize(project(true), name, command === 'init-strict' ? deliverySpec(await stdin()) : undefined);
  }
  if (command === 'verify-summary') {
    const sid = token(args[1], summaryId);
    const p = project(false);
    const status = checkSummary(parseFile(join(p.summaries, sid + '.json')), sid, p.id);
    if (status === 'pending') process.exitCode = 2;
    return { status };
  }
  const id = token(args[1], reviewId);
  const input = command === 'record' || command === 'publish' ? await stdin() : {};
  return task(project(false), id, command, input);
}

export async function runArchive(args: string[]) {
  process.umask(0o077);
  try {
    process.stdout.write(JSON.stringify(await main(args)) + '\n');
  } catch (e) {
    const error = e instanceof ArchiveError ? e : new ArchiveError('invalid_input_or_io_failure');
    process.stdout.write(JSON.stringify({ status: 'failed', error: error.message, ...error.details }) + '\n');
    process.exitCode = 1;
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runArchive(process.argv.slice(2));
}
