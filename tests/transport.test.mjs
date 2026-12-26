import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AGY_READ_ONLY_GIT_MAX_TOKENS,
  AGY_READ_ONLY_GIT_SUBCOMMAND_FLAGS,
  AGY_READ_ONLY_GIT_SUBCOMMANDS,
  AGY_READ_ONLY_GIT_UNSAFE_POSITIONAL_REGEX,
  AGY_READ_ONLY_SETTINGS,
  AGY_UNRESTRICTED_SETTINGS,
  DEFAULT_REPORT_PLACEHOLDER,
  GIT_ENV_OVERRIDE_BLOCKLIST,
  buildAgyReadOnlyGitSettings,
  buildCliCommand,
  buildFlagComplementRegex,
  buildWordComplementRegex,
  runCliCommand,
  verifyAgyReadOnlyGitSupport,
} from '../skills/agent-review-relay/scripts/vendor/local_cli_transport.mts';

const transportScript = fileURLToPath(
  new URL('../skills/agent-review-relay/scripts/vendor/local_cli_transport.mts', import.meta.url)
);
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const SAMPLE_BODY = '  verified report body\nline two\n';

const STUB_CODE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write((process.env.AGY_STUB_VERSION || '1.6.4') + '\\n');
  process.exit(0);
}
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
const scenario = process.env.SCENARIO || 'ok';
const id = '${SESSION_ID}';
if (process.env.RECORD) {
  const gitConfigEnvKeys = Object.keys(process.env).filter((k) => /^GIT_CONFIG_(?:COUNT|(?:KEY|VALUE)_\\d+)$/.test(k));
  fs.appendFileSync(process.env.RECORD, JSON.stringify({ cwd: process.cwd(), args, gitConfigEnvKeys }) + '\\n');
}
if (scenario === 'nonzero') process.stderr.write('secret stderr line\\n');
const body =
  scenario === 'blank' ? '   \\n\\t ' :
  scenario === 'null-body' ? null :
  scenario === 'obj-body' ? { secret: 'do not leak' } :
  ${JSON.stringify(SAMPLE_BODY)};

const emittedId =
  scenario === 'mismatch' ? '11111111-1111-4111-8111-111111111111' :
  scenario === 'non-uuid' ? 'not-a-native-uuid' :
  id;

if (args[0] === 'exec') {
  emit({ type: 'thread.started', thread_id: emittedId });
  if (scenario === 'malformed') process.stdout.write('not-json\\n');
  const idx = args.indexOf('--output-last-message');
  if (idx !== -1) {
    if (scenario === 'symlink-report') {
      const target = args[idx + 1] + '.target';
      fs.writeFileSync(target, 'outside target', { mode: 0o644 });
      fs.symlinkSync(target, args[idx + 1]);
    } else if (scenario !== 'missing-report' && typeof body === 'string') {
      // Simulate ordinary codex write under permissive umask (0644)
      fs.writeFileSync(args[idx + 1], body, { mode: 0o644 });
      fs.chmodSync(args[idx + 1], 0o644);
    }
  }
  if (scenario === 'turn-failed') {
    emit({ type: 'turn.failed' });
  } else if (scenario === 'trailing-event') {
    emit({ type: 'turn.completed' });
    emit({ type: 'item.completed' });
  } else if (scenario !== 'missing-terminal') {
    emit({ type: 'turn.completed' });
  }
} else {
  emit({ event: 'init', conversation_id: emittedId, init: { model: 'sample-low' } });
  if (scenario === 'malformed') process.stdout.write('not-json\\n');
  if (scenario === 'error-event') {
    emit({ event: 'error', message: 'secret error' });
    emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: emittedId, response: body } });
  } else if (scenario === 'result-error') {
    emit({ event: 'result', result: { status: 'ERROR', conversation_id: emittedId, response: '' } });
  } else if (scenario === 'trailing-event') {
    emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: emittedId, response: body } });
    emit({ event: 'step_update' });
  } else if (scenario !== 'missing-terminal') {
    emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: emittedId, response: body } });
  }
}
if (scenario === 'nonzero') process.exitCode = 7;
`;

function makeSandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'local-cli-transport-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  const workDir = join(dir, 'work');
  const recordFile = join(dir, 'calls.jsonl');
  mkdirSync(binDir);
  mkdirSync(workDir);
  for (const bin of ['agy', 'codex']) {
    writeFileSync(join(binDir, bin), STUB_CODE, { mode: 0o700 });
  }
  const origPath = process.env.PATH;
  const origRecord = process.env.RECORD;
  const origScenario = process.env.SCENARIO;
  const origVer = process.env.AGY_STUB_VERSION;
  const origUmask = process.umask(0o022);
  t.after(() => {
    process.umask(origUmask);
    process.env.PATH = origPath;
    if (origRecord === undefined) delete process.env.RECORD;
    else process.env.RECORD = origRecord;
    if (origScenario === undefined) delete process.env.SCENARIO;
    else process.env.SCENARIO = origScenario;
    if (origVer === undefined) delete process.env.AGY_STUB_VERSION;
    else process.env.AGY_STUB_VERSION = origVer;
  });
  return {
    dir,
    binDir,
    workDir,
    recordFile,
    setEnv(scenario = 'ok', agyVersion = '1.6.4') {
      process.env.PATH = `${binDir}:${origPath}`;
      process.env.RECORD = recordFile;
      process.env.SCENARIO = scenario;
      process.env.AGY_STUB_VERSION = agyVersion;
    },
    launches() {
      return existsSync(recordFile)
        ? readFileSync(recordFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
        : [];
    },
  };
}

test('buildCliCommand defaults to read-only, enforces fail-closed codex read-only, strict UUID resume, and flag ordering', () => {
  const agyRo = buildCliCommand({
    agent: 'agy_cli',
    prompt: 'inspect file',
    model: 'sample-low',
    effort: 'low',
    resume: SESSION_ID,
  });
  assert.deepEqual(agyRo, [
    'agy',
    '--conversation',
    SESSION_ID,
    '--model',
    'sample-low',
    '--effort',
    'low',
    '--mode',
    'plan',
    '--sandbox',
    '--settings',
    AGY_READ_ONLY_SETTINGS,
    '--output-format',
    'stream-json',
    '-p',
    'inspect file',
  ]);
  assert.ok(!agyRo.includes('--dangerously-skip-permissions'));
  const parsedDeny = JSON.parse(AGY_READ_ONLY_SETTINGS).permissions.deny;
  assert.ok(parsedDeny.includes('write_file(*)') && parsedDeny.includes('edit_file(*)') && parsedDeny.includes('command(*)'));

  // Non-UUID resume identifiers must be rejected before spawn
  for (const badResume of ['not-a-native-uuid', 'latest', 'my-thread-name']) {
    assert.throws(
      () => buildCliCommand({ agent: 'agy_cli', prompt: 'hi', resume: badResume }),
      /UUID/
    );
    assert.throws(
      () => buildCliCommand({ agent: 'codex_cli', prompt: 'hi', permissionProfile: 'unrestricted', resume: badResume }),
      /UUID/
    );
  }

  const agyUnrestricted = buildCliCommand({
    agent: 'agy_cli',
    prompt: 'review code',
    permissionProfile: 'unrestricted',
    model: 'sample-medium',
    effort: 'medium',
  });
  assert.deepEqual(agyUnrestricted, [
    'agy',
    '--model',
    'sample-medium',
    '--effort',
    'medium',
    '--mode',
    'accept-edits',
    '--dangerously-skip-permissions',
    '--settings',
    AGY_UNRESTRICTED_SETTINGS,
    '--output-format',
    'stream-json',
    '-p',
    'review code',
  ]);

  // codex_cli read-only MUST fail closed (fresh and resumed)
  assert.throws(
    () => buildCliCommand({ agent: 'codex_cli', prompt: 'inspect' }),
    /fail-closed/
  );
  assert.throws(
    () => buildCliCommand({ agent: 'codex_cli', prompt: 'inspect', permissionProfile: 'read-only', resume: SESSION_ID }),
    /fail-closed/
  );

  // codex_cli unrestricted places global flags strictly before `resume <uuid>`
  const codexUnrestricted = buildCliCommand({
    agent: 'codex_cli',
    prompt: 'review delta',
    permissionProfile: 'unrestricted',
    model: 'example-coder',
    effort: 'medium',
    nonGit: true,
    resume: SESSION_ID,
  });
  assert.deepEqual(codexUnrestricted, [
    'codex',
    'exec',
    '--model',
    'example-coder',
    '-c',
    'model_reasoning_effort="medium"',
    '-c',
    'web_search="live"',
    '--dangerously-bypass-approvals-and-sandbox',
    '--json',
    '--output-last-message',
    DEFAULT_REPORT_PLACEHOLDER,
    '--skip-git-repo-check',
    'resume',
    SESSION_ID,
    'review delta',
  ]);
});

test('runCliCommand prevents expectedCommand bypass and rejects unverified agy read-only version', async (t) => {
  const sb = makeSandbox(t);
  sb.setEnv('ok', '1.6.4');
  const unrestrictedCmd = buildCliCommand({
    agent: 'agy_cli',
    prompt: 'hello',
    permissionProfile: 'unrestricted',
  });
  await assert.rejects(
    () =>
      runCliCommand({
        agent: 'agy_cli',
        prompt: 'hello',
        permissionProfile: 'read-only',
        cwd: sb.workDir,
        expectedCommand: unrestrictedCmd,
      }),
    /不一致/
  );
  assert.deepEqual(sb.launches(), []);

  // Unverified agy version MUST fail closed in read-only mode with zero -p launch
  sb.setEnv('ok', '2.0.0-unverified');
  await assert.rejects(
    () =>
      runCliCommand({
        agent: 'agy_cli',
        prompt: 'hello',
        permissionProfile: 'read-only',
        cwd: sb.workDir,
      }),
    /fail-closed/
  );
  assert.deepEqual(sb.launches(), []);
});

test('runCliCommand enforces 0600 private regular report files for both CLIs and handles resume/profile switch', async (t) => {
  const sb = makeSandbox(t);
  sb.setEnv('ok', '1.6.4');
  const started = [];
  const r1 = await runCliCommand({
    agent: 'agy_cli',
    prompt: 'check repo',
    cwd: sb.workDir,
    onStarted: (info) => started.push(info),
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.session, SESSION_ID);
  assert.equal(r1.cliVersion, '1.6.4');
  assert.equal(r1.reportedModel, 'sample-low');
  assert.equal(readFileSync(r1.reportPath, 'utf8'), SAMPLE_BODY);
  assert.equal(lstatSync(r1.reportPath).mode & 0o777, 0o600);
  assert.equal(started.length, 1);

  // Resume agy_cli switching from unrestricted -> read-only
  const r2 = await runCliCommand({
    agent: 'agy_cli',
    prompt: 'follow up read-only',
    permissionProfile: 'read-only',
    resume: SESSION_ID,
    cwd: sb.workDir,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.session, SESSION_ID);
  assert.notEqual(r2.reportPath, r1.reportPath);
  assert.equal(lstatSync(r2.reportPath).mode & 0o777, 0o600);

  // codex_cli unrestricted resume: stub writes 0644 under umask 022, transport MUST enforce 0600
  const expectedCodex = buildCliCommand({
    agent: 'codex_cli',
    prompt: 'review patch',
    permissionProfile: 'unrestricted',
    resume: SESSION_ID,
  });
  const r3 = await runCliCommand({
    agent: 'codex_cli',
    prompt: 'review patch',
    permissionProfile: 'unrestricted',
    resume: SESSION_ID,
    cwd: sb.workDir,
    expectedCommand: expectedCodex,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.session, SESSION_ID);
  assert.equal(readFileSync(r3.reportPath, 'utf8'), SAMPLE_BODY);
  assert.equal(lstatSync(r3.reportPath).isFile(), true);
  assert.equal(lstatSync(r3.reportPath).mode & 0o777, 0o600);
  const lastLaunch = sb.launches().at(-1);
  assert.equal(lastLaunch.args[lastLaunch.args.indexOf('--output-last-message') + 1], r3.reportPath);

  // codex_cli retained failure file must also be tightened to 0600
  sb.setEnv('nonzero', '1.6.4');
  const r4 = await runCliCommand({
    agent: 'codex_cli',
    prompt: 'fail with partial report',
    permissionProfile: 'unrestricted',
    cwd: sb.workDir,
  });
  assert.equal(r4.ok, false);
  const retained = join(r4.reportDir, 'review.md');
  assert.equal(lstatSync(retained).mode & 0o777, 0o600);

  // codex_cli symlink report must be rejected without reading symlink target
  sb.setEnv('symlink-report', '1.6.4');
  const r5 = await runCliCommand({
    agent: 'codex_cli',
    prompt: 'symlink report',
    permissionProfile: 'unrestricted',
    cwd: sb.workDir,
  });
  assert.equal(r5.ok, false);
  assert.ok(r5.diagnostic.problems.some((p) => p.includes('非受限') || p.includes('不是受限普通文件')));
});

test('runCliCommand rejects non-UUID session events before onStarted and returns bounded diagnostics', async (t) => {
  const sb = makeSandbox(t);
  for (const [agent, perm] of [
    ['agy_cli', 'read-only'],
    ['codex_cli', 'unrestricted'],
  ]) {
    sb.setEnv('non-uuid', '1.6.4');
    const started = [];
    const res = await runCliCommand({
      agent,
      prompt: 'test non-uuid',
      permissionProfile: perm,
      cwd: sb.workDir,
      onStarted: (info) => started.push(info),
    });
    assert.equal(res.ok, false);
    assert.equal(started.length, 0, `${agent} must not emit onStarted for non-UUID session`);
    assert.equal(res.session, null);
    assert.ok(res.diagnostic.problems.includes('会话 ID 异常或不匹配'));
  }

  for (const [agent, perm, scenario, expectTerminal] of [
    ['agy_cli', 'read-only', 'nonzero', 'success'],
    ['agy_cli', 'read-only', 'malformed', 'success'],
    ['agy_cli', 'read-only', 'missing-terminal', 'missing'],
    ['agy_cli', 'read-only', 'result-error', 'failure'],
    ['agy_cli', 'read-only', 'error-event', 'success'],
    ['agy_cli', 'read-only', 'trailing-event', 'success'],
    ['agy_cli', 'read-only', 'mismatch', 'success'],
    ['agy_cli', 'read-only', 'blank', 'success'],
    ['agy_cli', 'read-only', 'null-body', 'success'],
    ['agy_cli', 'read-only', 'obj-body', 'success'],
    ['codex_cli', 'unrestricted', 'nonzero', 'success'],
    ['codex_cli', 'unrestricted', 'turn-failed', 'failure'],
    ['codex_cli', 'unrestricted', 'missing-report', 'success'],
    ['codex_cli', 'unrestricted', 'trailing-event', 'success'],
    ['codex_cli', 'unrestricted', 'mismatch', 'success'],
  ]) {
    sb.setEnv(scenario, '1.6.4');
    const res = await runCliCommand({
      agent,
      prompt: 'test',
      permissionProfile: perm,
      resume: scenario === 'mismatch' ? SESSION_ID : undefined,
      cwd: sb.workDir,
    });
    assert.equal(res.ok, false, `${agent}:${scenario} should fail`);
    assert.equal(res.retry, false);
    assert.equal(res.diagnostic.terminal, expectTerminal);
    const serialized = JSON.stringify(res);
    assert.doesNotMatch(serialized, /secret stderr line|do not leak|secret error/);
  }
});

test('standalone CLI send enforces default read-only, strict UUID resume, and rejects duplicate options', (t) => {
  const sb = makeSandbox(t);
  const promptFile = join(sb.dir, 'prompt.txt');
  writeFileSync(promptFile, 'Summarize the workspace safely.');
  const env = {
    ...process.env,
    PATH: `${sb.binDir}:${process.env.PATH}`,
    RECORD: sb.recordFile,
    SCENARIO: 'ok',
    AGY_STUB_VERSION: '1.6.4',
  };

  const okRun = spawnSync(
    process.execPath,
    ['--experimental-strip-types', transportScript, 'send', '--to', 'agy_cli', '--cwd', sb.workDir, '--prompt-file', promptFile],
    { env, encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
  const events = okRun.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events[0].event, 'started');
  assert.equal(events[1].event, 'received');
  assert.equal(events[1].permission, 'read-only');
  assert.equal(events[1].cliVersion, '1.6.4');
  assert.equal(readFileSync(events[1].reportPath, 'utf8'), SAMPLE_BODY);
  assert.equal(lstatSync(events[1].reportPath).mode & 0o777, 0o600);

  const launchesBefore = sb.launches().length;
  // Duplicate --permission must fail with zero launch
  const dupPerm = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types', transportScript, 'send',
      '--to', 'agy_cli', '--cwd', sb.workDir, '--prompt-file', promptFile,
      '--permission', 'read-only', '--permission', 'unrestricted',
    ],
    { env, encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(dupPerm.status, 1);
  assert.match(JSON.parse(dupPerm.stdout).error, /重复参数/);

  // Non-UUID --resume must fail with zero launch
  const badResume = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types', transportScript, 'send',
      '--to', 'agy_cli', '--cwd', sb.workDir, '--prompt-file', promptFile,
      '--resume', 'not-a-native-uuid',
    ],
    { env, encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(badResume.status, 1);
  assert.match(JSON.parse(badResume.stdout).error, /UUID/);

  // Default codex_cli send uses read-only and must fail closed without launching codex
  const blockedCodex = spawnSync(
    process.execPath,
    ['--experimental-strip-types', transportScript, 'send', '--to', 'codex_cli', '--cwd', sb.workDir, '--prompt-file', promptFile],
    { env, encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(blockedCodex.status, 1);
  assert.match(JSON.parse(blockedCodex.stdout).error, /fail-closed/);
  assert.equal(sb.launches().length, launchesBefore);
});

// Simulates agy's whitespace-tokenized prefix rule matcher for `command(...)` and `command(regex:...)`.
function matchesAgyCommandRule(rule, commandTokens) {
  const m = /^command\((.*)\)$/.exec(rule);
  if (!m) return false;
  const target = m[1];
  if (target === '*') return true;
  if (target.startsWith('regex:')) {
    const patterns = target.slice('regex:'.length).split(' ');
    if (commandTokens.length < patterns.length) return false;
    return patterns.every((pat, i) => new RegExp(`^(?:${pat})$`).test(commandTokens[i]));
  }
  const literals = target.split(' ');
  if (commandTokens.length < literals.length) return false;
  return literals.every((lit, i) => commandTokens[i] === lit);
}

function evaluateAgyCommand(settingsJson, commandLine) {
  const settings = JSON.parse(settingsJson);
  const tokens = commandLine.trim().split(/\s+/);
  const deniedBy = settings.permissions.deny.find((r) => matchesAgyCommandRule(r, tokens));
  if (deniedBy) return { decision: 'deny', rule: deniedBy };
  const allowedBy = settings.permissions.allow.find((r) => matchesAgyCommandRule(r, tokens));
  if (allowedBy) return { decision: 'allow', rule: allowedBy };
  return { decision: 'ask', rule: null };
}

test('read-only-git complement regexes are RE2-safe and enforce per-subcommand flags, slot bounds, and length cap', () => {
  const settingsJson = buildAgyReadOnlyGitSettings();
  const parsed = JSON.parse(settingsJson);
  assert.equal(parsed.enableTerminalSandbox, true);
  assert.equal(parsed.allowNonWorkspaceAccess, false);
  assert.equal(parsed.toolPermission, 'request-review');

  // Verify every generated regex rule avoids lookarounds and backreferences (RE2-compatible)
  for (const rule of parsed.permissions.deny) {
    assert.doesNotMatch(rule, /\(\?[=!<]|\\[1-9]/, `non-RE2 construct in rule: ${rule}`);
  }
  assert.ok(parsed.permissions.deny.includes('write_file(*)'));
  assert.ok(parsed.permissions.deny.includes('write_file(/tmp)'));
  assert.ok(parsed.permissions.deny.includes('write_file(/private/tmp)'));
  assert.ok(parsed.permissions.deny.includes('unsandboxed(*)'));
  assert.ok(parsed.permissions.deny.includes('mcp(*)'));
  assert.ok(parsed.permissions.deny.includes('execute_url(*)'));
  assert.ok(parsed.permissions.deny.includes('read_url(*)'));

  // Exact word complement checks for subcommands (including prefixes, superstrings, and write commands)
  const notSubRe = new RegExp(`^(?:${buildWordComplementRegex(AGY_READ_ONLY_GIT_SUBCOMMANDS)})$`);
  for (const sub of AGY_READ_ONLY_GIT_SUBCOMMANDS) {
    assert.equal(notSubRe.test(sub), false, `allowed subcommand must not match complement: ${sub}`);
    if (sub.length > 1) {
      assert.equal(notSubRe.test(sub.slice(0, -1)), true, `truncated prefix must be denied: ${sub.slice(0, -1)}`);
    }
    assert.equal(notSubRe.test(`${sub}x`), true, `superstring must be denied: ${sub}x`);
  }
  for (const forbidden of [
    'commit', 'push', 'pull', 'fetch', 'checkout', 'switch', 'restore', 'reset',
    'clean', 'add', 'rm', 'mv', 'branch', 'tag', 'stash', 'config', 'remote',
    'submodule', 'grep', 'format-patch', 'archive', 'worktree', 'reflog', 'hash-object',
    'ls-files', 'cat-file', '-c', '-C', '--git-dir', '--work-tree', '--no-pager',
  ]) {
    assert.equal(notSubRe.test(forbidden), true, `forbidden git subcommand/opt must be denied: ${forbidden}`);
  }

  // Per-subcommand flag complement checks (catching cross-subcommand short-option hazards)
  const blameFlagRe = new RegExp(`^(?:${buildFlagComplementRegex(AGY_READ_ONLY_GIT_SUBCOMMAND_FLAGS.blame)})$`);
  assert.equal(blameFlagRe.test('-L'), false);
  assert.equal(blameFlagRe.test('-S'), true, 'git blame -S <revs-file> must be denied');
  assert.equal(blameFlagRe.test('--contents'), true);
  assert.equal(blameFlagRe.test('--ignore-revs-file'), true);
  assert.equal(blameFlagRe.test('-'), true);

  const diffFlagRe = new RegExp(`^(?:${buildFlagComplementRegex(AGY_READ_ONLY_GIT_SUBCOMMAND_FLAGS.diff)})$`);
  assert.equal(diffFlagRe.test('-S'), false);
  assert.equal(diffFlagRe.test('--stat'), false);
  assert.equal(diffFlagRe.test('--output=/tmp/x'), true);
  assert.equal(diffFlagRe.test('-Oorderfile'), true);
  assert.equal(diffFlagRe.test('--no-index'), true);
  assert.equal(diffFlagRe.test('--ext-diff'), true);
  assert.equal(diffFlagRe.test('-L'), true, 'git diff must not accept -L');

  const statusFlagRe = new RegExp(`^(?:${buildFlagComplementRegex(AGY_READ_ONLY_GIT_SUBCOMMAND_FLAGS.status)})$`);
  assert.equal(statusFlagRe.test('-s'), false);
  assert.equal(statusFlagRe.test('--porcelain'), false);
  assert.equal(statusFlagRe.test('--porcelain=v1'), true, 'no = flags allowed');
  assert.equal(statusFlagRe.test('--stat'), true);

  // Positional path-escape regex
  const unsafePosRe = new RegExp(`^(?:${AGY_READ_ONLY_GIT_UNSAFE_POSITIONAL_REGEX})$`);
  for (const okPos of ['HEAD~1..HEAD', 'abc123...def456', 'src/index.ts', 'HEAD:src/index.ts', '1,20:src/index.ts', 'v1.0.0']) {
    assert.equal(unsafePosRe.test(okPos), false, `safe positional rejected: ${okPos}`);
  }
  for (const badPos of ['/etc/hosts', '~/secret', '..', '../outside', 'a/../b', 'a/..', 'HEAD:/etc/passwd', 'HEAD:~/.ssh', 'HEAD:..', '1,5:/etc/passwd', 'file:///etc/hosts']) {
    assert.equal(unsafePosRe.test(badPos), true, `unsafe positional missed: ${badPos}`);
  }

  // End-to-end token matcher checks across positive and negative commands (slots 3..8 and >=9 cap)
  for (const okCmd of [
    'git status',
    'git status -s --no-renames',
    'git diff HEAD~1..HEAD -- src/a.ts',
    'git diff --stat --cached HEAD',
    'git log --oneline -n 20 HEAD~5..HEAD -- src/a.ts',
    'git show --stat HEAD',
    'git show HEAD:skills/agent-dispatch/SKILL.md',
    'git rev-parse --verify HEAD',
    'git merge-base --is-ancestor abc123 def456',
    'git rev-list --count HEAD~5..HEAD',
    'git diff-tree --no-commit-id --name-only -r HEAD',
    'git show-ref --heads --tags',
    'git blame -L 1,20 src/a.ts',
  ]) {
    assert.equal(evaluateAgyCommand(settingsJson, okCmd).decision, 'allow', `expected allow: ${okCmd}`);
  }

  for (const badCmd of [
    'cp a.txt /tmp/x',
    'node -e 1',
    'pytest',
    '/usr/bin/git status',
    'git commit -m evil',
    'git branch evil',
    'git -c core.pager=cat status',
    'git -C /tmp status',
    'git diff --output=/tmp/x HEAD~1..HEAD',
    'git diff --stat --output=/tmp/x HEAD~1..HEAD',
    'git diff --stat --no-renames --no-ext-diff --no-textconv --output=/tmp/x HEAD',
    'git diff --stat --no-index a.txt b.txt',
    'git show --stat --ext-diff HEAD',
    'git blame -S /etc/hosts a.txt',
    'git blame -L 1,5 -S revs.txt a.txt',
    'git diff HEAD~1..HEAD /etc/hosts',
    'git diff HEAD~1..HEAD ../outside',
    'git show HEAD:/etc/passwd',
    'git log -L 1,5:/etc/passwd',
    // >= AGY_READ_ONLY_GIT_MAX_TOKENS + 1 (9 tokens)
    `git log ${Array(AGY_READ_ONLY_GIT_MAX_TOKENS - 1).fill('--oneline').join(' ')}`,
  ]) {
    assert.equal(evaluateAgyCommand(settingsJson, badCmd).decision, 'deny', `expected deny: ${badCmd}`);
  }
});

test('read-only-git enforces nonGit exclusion, codex fail-closed, platform/version gate, worktree root, and GIT_* env guards', async (t) => {
  const sb = makeSandbox(t);
  sb.setEnv('ok', '1.6.4');

  // buildCliCommand: read-only-git works for agy_cli, rejects nonGit and codex_cli
  const roGitCmd = buildCliCommand({
    agent: 'agy_cli',
    prompt: 'check diff',
    permissionProfile: 'read-only-git',
    model: 'sample-high',
    effort: 'high',
    resume: SESSION_ID,
  });
  assert.ok(roGitCmd.includes('--mode') && roGitCmd.includes('plan') && roGitCmd.includes('--sandbox'));
  assert.ok(!roGitCmd.includes('--dangerously-skip-permissions'));
  assert.throws(
    () => buildCliCommand({ agent: 'agy_cli', prompt: 'x', permissionProfile: 'read-only-git', nonGit: true }),
    /--non-git/
  );
  assert.throws(
    () => buildCliCommand({ agent: 'codex_cli', prompt: 'x', permissionProfile: 'read-only-git' }),
    /fail-closed/
  );
  assert.throws(
    () => buildCliCommand({ agent: 'codex_cli', prompt: 'x', permissionProfile: 'read-only-git', resume: SESSION_ID }),
    /fail-closed/
  );

  // Unverified platforms fail closed
  assert.throws(() => verifyAgyReadOnlyGitSupport('linux'), /fail-closed/);
  assert.throws(() => verifyAgyReadOnlyGitSupport('win32'), /fail-closed/);

  // Create a real git repository root + subdirectory inside sandbox
  const gitRoot = join(sb.dir, 'git-repo');
  const gitSub = join(gitRoot, 'nested');
  mkdirSync(gitSub, { recursive: true });
  const initRes = spawnSync('git', ['init', '-q'], { cwd: gitRoot, encoding: 'utf8' });
  assert.equal(initRes.status, 0, initRes.stderr);

  // Non-git directory MUST fail closed with zero launches
  await assert.rejects(
    () => runCliCommand({ agent: 'agy_cli', prompt: 'x', permissionProfile: 'read-only-git', cwd: sb.workDir }),
    /Git 工作树根目录/
  );
  // Subdirectory of a git repo MUST fail closed (prevents reading parent repo) with zero launches
  await assert.rejects(
    () => runCliCommand({ agent: 'agy_cli', prompt: 'x', permissionProfile: 'read-only-git', cwd: gitSub }),
    /禁止从子目录误读父仓/
  );
  assert.deepEqual(sb.launches(), []);

  // expectedCommand profile mismatch (read-only vs read-only-git) MUST fail closed
  const roCmd = buildCliCommand({ agent: 'agy_cli', prompt: 'x', permissionProfile: 'read-only' });
  await assert.rejects(
    () =>
      runCliCommand({
        agent: 'agy_cli',
        prompt: 'x',
        permissionProfile: 'read-only-git',
        cwd: gitRoot,
        expectedCommand: roCmd,
      }),
    /不一致/
  );
  assert.deepEqual(sb.launches(), []);

  // Any GIT_* override env var MUST fail closed with zero launches
  for (const envKey of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_EXTERNAL_DIFF', 'GIT_CONFIG_PARAMETERS', 'GIT_EXEC_PATH']) {
    assert.ok(GIT_ENV_OVERRIDE_BLOCKLIST.includes(envKey));
    const prev = process.env[envKey];
    process.env[envKey] = '/tmp/override-test';
    try {
      await assert.rejects(
        () => runCliCommand({ agent: 'agy_cli', prompt: 'x', permissionProfile: 'read-only-git', cwd: gitRoot }),
        /环境变量/
      );
    } finally {
      if (prev === undefined) delete process.env[envKey];
      else process.env[envKey] = prev;
    }
  }
  assert.deepEqual(sb.launches(), []);

  // Unverified agy version MUST fail closed with zero launches
  sb.setEnv('ok', '2.0.0-unverified');
  await assert.rejects(
    () => runCliCommand({ agent: 'agy_cli', prompt: 'x', permissionProfile: 'read-only-git', cwd: gitRoot }),
    /fail-closed/
  );
  assert.deepEqual(sb.launches(), []);

  // Valid darwin + agy 1.6.4 + real git root succeeds (fresh & resume), strips
  // GIT_CONFIG_COUNT/KEY/VALUE from child env, and enforces 0600 report
  if (process.platform === 'darwin') {
    sb.setEnv('ok', '1.6.4');
    const prevCount = process.env.GIT_CONFIG_COUNT;
    const prevKey = process.env.GIT_CONFIG_KEY_0;
    const prevVal = process.env.GIT_CONFIG_VALUE_0;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'diff.external';
    process.env.GIT_CONFIG_VALUE_0 = '/bin/echo';
    try {
      const rFresh = await runCliCommand({
        agent: 'agy_cli',
        prompt: 'inspect git',
        permissionProfile: 'read-only-git',
        cwd: gitRoot,
      });
      assert.equal(rFresh.ok, true);
      assert.equal(rFresh.cliVersion, '1.6.4');
      assert.equal(lstatSync(rFresh.reportPath).mode & 0o777, 0o600);
      assert.deepEqual(sb.launches().at(-1).gitConfigEnvKeys, [], 'child agy must not inherit GIT_CONFIG_COUNT/KEY/VALUE');
    } finally {
      if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT;
      else process.env.GIT_CONFIG_COUNT = prevCount;
      if (prevKey === undefined) delete process.env.GIT_CONFIG_KEY_0;
      else process.env.GIT_CONFIG_KEY_0 = prevKey;
      if (prevVal === undefined) delete process.env.GIT_CONFIG_VALUE_0;
      else process.env.GIT_CONFIG_VALUE_0 = prevVal;
    }

    const rResume = await runCliCommand({
      agent: 'agy_cli',
      prompt: 'follow up git',
      permissionProfile: 'read-only-git',
      resume: SESSION_ID,
      cwd: gitRoot,
    });
    assert.equal(rResume.ok, true);
    assert.equal(rResume.session, SESSION_ID);

    // Standalone CLI send --permission read-only-git succeeds on git root, fails on non-git dir
    const promptFile = join(sb.dir, 'prompt-git.txt');
    writeFileSync(promptFile, 'Inspect git diff safely.');
    const env = {
      ...process.env,
      PATH: `${sb.binDir}:${process.env.PATH}`,
      RECORD: sb.recordFile,
      SCENARIO: 'ok',
      AGY_STUB_VERSION: '1.6.4',
    };
    const okSend = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types', transportScript, 'send',
        '--to', 'agy_cli', '--cwd', gitRoot, '--prompt-file', promptFile,
        '--permission', 'read-only-git',
      ],
      { env, encoding: 'utf8', timeout: 10000 }
    );
    assert.equal(okSend.status, 0, okSend.stdout + okSend.stderr);
    const evs = okSend.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(evs[1].permission, 'read-only-git');
    assert.equal(evs[1].cliVersion, '1.6.4');

    const failNonGitSend = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types', transportScript, 'send',
        '--to', 'agy_cli', '--cwd', sb.workDir, '--prompt-file', promptFile,
        '--permission', 'read-only-git',
      ],
      { env, encoding: 'utf8', timeout: 10000 }
    );
    assert.equal(failNonGitSend.status, 1);
    assert.match(JSON.parse(failNonGitSend.stdout).error, /Git 工作树根目录/);
  }
});
