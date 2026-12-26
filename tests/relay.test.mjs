import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  realpathSync,
  cpSync,
  symlinkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const skill = fileURLToPath(new URL('../skills/agent-review-relay', import.meta.url));
const session = '22222222-2222-4222-8222-222222222222';
const text = 'Review the changes to the sample calculator.';
const raw = '  复审原文\n第二行\n\n';

// Both executables are local stubs. A launch is observable even if it produces no events.
const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
if (args[0] === '--version') {
  process.stdout.write(process.env.TEST_VERSION || '1.6.4');
  process.exit(0);
}
const mode = process.env.SCENARIO;
const id = '${session}';
fs.appendFileSync(process.env.RECORD, JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
if (mode === 'nonzero') process.stderr.write('synthetic private diagnostic\\n');
if (mode === 'mutate-submodule') fs.writeFileSync('nested/tracked', 'changed by reviewer');
if (mode === 'lost-git') fs.renameSync('.git', 'moved-git');
if (mode === 'touch' || mode === 'empty-touch') fs.writeFileSync('changed', 'unexpected');
if (mode === 'mutate-untracked') fs.writeFileSync('pending', 'tampered');
if (mode === 'mutate-dirty') fs.writeFileSync('tracked.txt', 'tampered');
if (mode === 'mutate-staged') {
  fs.writeFileSync('staged.txt', 'tampered-staged');
  execFileSync('git', ['add', 'staged.txt']);
}
if (mode === 'commit-clean') {
  fs.writeFileSync('fix.txt', 'fixed');
  execFileSync('git', ['commit', '--only', '-m', 'review fix', '--', 'fix.txt']);
}
if (mode === 'switch-branch') {
  execFileSync('git', ['checkout', '-qb', 'sneaky']);
  execFileSync('git', ['commit', '--allow-empty', '-m', 'review fix']);
}
if (mode === 'detach') execFileSync('git', ['checkout', '-q', '--detach', 'HEAD']);
if (mode === 'commit') execFileSync('git', ['commit', '--allow-empty', '-m', 'review fix']);
const response = mode === 'lost-git' ? '' : mode === 'missing-response' ? undefined :
  mode === 'object' ? { private: 'synthetic private diagnostic' } :
  mode === 'null' ? null : mode === 'empty-touch' ? '' : mode === 'empty' ? '   ' : ${JSON.stringify(raw)};
if (args[0] === 'exec') {
  emit({ type: 'thread.started', thread_id: id });
  if (mode !== 'missing') fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], response);
  if (mode === 'failed-then-success') {
    emit({ type: 'turn.failed' });
    emit({ type: 'turn.completed' });
  } else {
    emit({ type: mode === 'failed' ? 'turn.failed' : 'turn.completed' });
  }
} else {
  emit({ event: 'init', conversation_id: id, init: { model: 'sample-model' } });
  emit({ event: 'step_update', delta: 'never a report' });
  if (mode === 'malformed') process.stdout.write('not json\\n');
  if (mode === 'failed-then-success') {
    emit({ event: 'result', result: { status: 'ERROR', conversation_id: id, response: '' } });
    emit({ event: 'result', result: { status: 'SUCCESS', conversation_id: id, response } });
  } else if (mode !== 'partial') {
    emit({ event: 'result', result: {
      status: mode === 'failed' ? 'ERROR' : 'SUCCESS',
      conversation_id: mode === 'mismatch' ? 'wrong' : id, response,
    } });
  }
}
if (mode === 'nonzero') process.exitCode = 7;
`;

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'work tree');
  const calls = join(dir, 'calls');
  mkdirSync(cwd);
  const install = join(dir, 'skills', 'agent-review-relay');
  cpSync(skill, install, { recursive: true });
  const entry = join(install, 'scripts', 'cross-review.mts');
  for (const name of ['agy', 'codex']) writeFileSync(join(dir, name), stub, { mode: 0o700 });
  const env = {
    PATH: dir + ':' + process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    RECORD: calls,
    AGENT_DISPATCH_LOCAL_CLI: join(dir, 'missing.mts'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '-qm', 'base', '--allow-empty');
  const base = git('rev-parse', 'HEAD');
  git('commit', '-qm', 'target', '--allow-empty');
  const target = git('rev-parse', 'HEAD');
  const common = ['--author', 'codex', '--request', text, '--round', '1'];
  const args = [...common, '--base', base, '--target', target];
  const invoke = (action, opts, { status = 0, scenario = '', root = cwd, extraEnv = {} } = {}) => {
    const mergedEnv = { ...env, SCENARIO: scenario, ...extraEnv };
    for (const [k, v] of Object.entries(mergedEnv)) {
      if (v === undefined) delete mergedEnv[k];
    }
    const r = spawnSync(process.execPath, ['--experimental-strip-types', entry, action, ...opts], {
      cwd: root,
      env: mergedEnv,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr + r.stdout, /synthetic private diagnostic|never a report/);
    const events = r.stdout
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
    return events.at(-1);
  };
  const plan = (params = args, cfg) => invoke('plan', params, cfg);
  const run = (params, id, cfg) => invoke('run', [...params, '--plan', id], cfg);
  const launches = () =>
    existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { entry, args, common, plan, run, invoke, git, dir, cwd, launches, target, base };
}

test('copied Skill defaults to file-only reports, independent of installed adapters', t => {
  const {plan,run,args,launches,dir,entry} = fixture(t);
  const p = plan();
  assert.equal(p.mode, 'report');
  assert.equal(p.permission, 'read-only');
  assert.equal(p.cliVersion, '1.6.4');
  assert.ok(p.command.includes('--sandbox'));
  assert.ok(!p.command.includes('--model') && !p.command.includes('--effort'));
  assert.match(p.transport.realpath, /vendor\/local_cli_transport.mts$/);
  assert.deepEqual(launches(), []);
  const event = run(args,p.id);
  assert.equal(event.session,session);
  assert.equal(readFileSync(event.report,'utf8'),raw);
  const more = [...args, '--resume', session, '--model', 'sample-model', '--effort', 'high'];
  const q = plan(more);
  assert.deepEqual(q.command.slice(1,7), ['--conversation',session,'--model','sample-model','--effort','high']);
  assert.equal(run(more,q.id).session,session);
  assert.equal(launches().length,2);
  assert.ok(!existsSync(join(dir,'.agents','reviews')));
  const linked = join(dir,'review.mts');
  symlinkSync(entry,linked);
  const result = spawnSync(process.execPath,['--experimental-strip-types',linked,'blocked','--target','example','--reason','blocked'], {env:{HOME:dir,PATH:dir},encoding:'utf8'});
  assert.equal(result.status,2);
  assert.equal(JSON.parse(result.stdout).retry,false);
});

test('policy and client permissions are independent, relay is explicit and preserves the parent chain', t => {
  const {plan,run,args,launches,git,target} = fixture(t);
  const wide = [...args,'--permission','unrestricted'];
  const relay = [...wide,'--mode','relay'];
  const report = plan(wide);
  assert.equal(report.mode,'report');
  assert.match(report.approval,/outside this workspace/);
  for (const bad of [['--mode','relay'],['--mode','edit'],['--model','--mode'],['--effort','x"'],['--permission','unknown'],['--mode','report','--mode','relay']]) plan([...args,...bad], {status:1});
  const quoted = [...relay,'--user-read-only','Please do a read-only review'];
  quoted[3] = 'Please do a read-only review';
  plan(quoted,{status:1});
  const proposal=join(skill, 'scripts', 'cross-review.mts');
  plan([...relay.slice(0,6),'--target',target,'--proposal',proposal,'--permission','unrestricted','--mode','relay'],{status:1});
  run(relay,report.id,{status:1});
  assert.deepEqual(launches(),[]);
  const result=run(relay,plan(relay).id,{scenario:'commit'});
  assert.equal(result.changed,true);
  assert.equal(result.unexpected,false);
  assert.equal(git('rev-parse','HEAD^'),target);
});

test('codex requires explicit full access, agy and legacy author aliases choose the same reviewer',t=>{
  const {args,plan,run}=fixture(t);
  for(const name of ['agy','gemini']) {
    const reverse=[...args]; reverse[1]=name;
    plan(reverse,{status:1});
    plan([...reverse,'--permission','read-only-git'],{status:1});
    const opts=[...reverse,'--permission','unrestricted','--resume',session];
    const p=plan(opts);
    assert.equal(p.command[0],'codex');
    assert.equal(p.reviewer.model,undefined);
    assert.equal(run(opts,p.id).session,session);
  }
});

test('unsafe plans and changed paths, version, script, adapter, request or Git state cannot launch',t=>{
  const {args,dir,cwd,entry,plan,run,launches,git}=fixture(t);
  const p=plan();
  const badVersion={status:1,extraEnv:{TEST_VERSION:'0.0.1'}};
  plan(args,badVersion);
  run(args,p.id,badVersion);
  const alternate=join(dir,'other'); mkdirSync(alternate);
  cpSync(join(dir,'agy'),join(alternate,'agy'));
  run(args,p.id,{status:1,extraEnv:{PATH:alternate+':'+dir+':'+process.env.PATH}});
  run([...args,'--model','different'],p.id,{status:1});
  git('checkout','-qb','other'); run(args,p.id,{status:1});
  git('checkout','-q','-');
  writeFileSync(join(cwd,'new'),'x');
  plan(args,{status:1});
  run([...args,'--preserve-dirty'],p.id,{status:1});
  rmSync(join(cwd,'new'));
  writeFileSync(entry,'\n// updated\n',{flag:'a'});
  run(args,p.id,{status:1});
  writeFileSync(p.transport.realpath,'\nthrow Error("should never evaluate")\n',{flag:'a'});
  assert.match(plan(args,{status:1}).error,/Bundled transport changed/);
  assert.deepEqual(launches(),[]);
});

test('Git permission validates platform, version, environment, and temp directory at plan and run',t=>{
  const {args,common,dir,plan,run,launches}=fixture(t);
  const opts=[...args,'--permission','read-only-git'];
  plan([...common,'--non-git','--permission','read-only-git'],{status:1,root:dir});
  plan(opts,{status:1,extraEnv:{GIT_EXTERNAL_DIFF:'alternate'}});
  plan(opts,{status:1,extraEnv:{TEST_VERSION:'0.0.1'}});
  if(process.platform !== 'darwin'){plan(opts,{status:1});return;}
  const p=plan(opts);
  assert.equal(p.permission,'read-only-git');
  const other=join(dir,'other'); mkdirSync(other);
  run(opts,p.id,{status:1,extraEnv:{TMPDIR:other}});
  run(opts,p.id,{status:1,extraEnv:{GIT_CONFIG_PARAMETERS:'test'}});
  assert.deepEqual(launches(),[]);
  assert.equal(run(opts,p.id).unexpected,false);
});

test('proposal identity, non-Git mode, failures, and report-only writes',t=>{
  const {args,dir,common,target,plan,run,launches}=fixture(t);
  const proposal=join(dir,'plan.txt');
  writeFileSync(proposal,'First draft');
  const opts=[...common,'--target',target,'--proposal',proposal];
  const p=plan(opts);
  writeFileSync(proposal,'New draft');
  run(opts,p.id,{status:1});
  assert.deepEqual(launches(),[]);
  const nongit=[...common,'--non-git'];
  assert.equal(plan(nongit,{root:dir}).mode,'report');
  const q=plan(args);
  for(const scenario of ['empty','malformed','nonzero','failed-then-success','mismatch']) {
    assert.equal(run(args,q.id,{scenario,status:1}).retry,false);
  }
  assert.equal(run(args,q.id,{scenario:'commit',status:1}).status,'failed');
});
