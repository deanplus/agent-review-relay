import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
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
const id = process.env.TEST_SESSION || '${session}';
fs.appendFileSync(process.env.RECORD, JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
if (mode === 'nonzero') process.stderr.write('synthetic private diagnostic\\n');
if (mode === 'mutate-submodule') fs.writeFileSync('nested/tracked', 'changed by reviewer');
if (mode === 'lost-git') fs.renameSync('.git', 'moved-git');
if (mode === 'touch' || mode === 'empty-touch') fs.writeFileSync('changed', 'unexpected');
if (mode === 'mutate-untracked') fs.writeFileSync('pending', 'tampered');
if (mode === 'mutate-dirty') fs.writeFileSync('tracked.txt', 'tampered');
if (mode === 'stage-only') execFileSync('git', ['add', '--', 'pending']);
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
  mode === 'null' ? null : mode === 'empty-touch' ? '' : mode === 'empty' ? '   ' : process.env.TEST_RESULT || ${JSON.stringify(raw)};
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

function fixture(t, script = 'cross-review.mts') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'work tree');
  const calls = join(dir, 'calls');
  mkdirSync(cwd);
  const install = join(dir, 'skills', 'agent-review-relay');
  cpSync(skill, install, { recursive: true });
  const entry = join(install, 'scripts', script);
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
  const invoke = (action, opts, { status = 0, scenario = '', root = cwd, extraEnv = {}, input, inspect } = {}) => {
    const mergedEnv = { ...env, SCENARIO: scenario, ...extraEnv };
    for (const [k, v] of Object.entries(mergedEnv)) {
      if (v === undefined) delete mergedEnv[k];
    }
    const r = spawnSync(process.execPath, ['--experimental-strip-types', entry, action, ...opts], {
      cwd: root,
      env: mergedEnv, input: input && JSON.stringify(input),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr + r.stdout, /synthetic private diagnostic|never a report/);
    const events = r.stdout
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
    inspect?.(events);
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
  assert.equal(result.target,target);
  assert.equal(result.head,git('rev-parse','HEAD'));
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

test('codex read-only fails closed with permission error even when codex is absent from PATH', t => {
  const { args, dir, plan } = fixture(t);
  const agyOnly = join(dir, 'agy-only');
  mkdirSync(agyOnly);
  cpSync(join(dir, 'agy'), join(agyOnly, 'agy'));
  const reverse = [...args];
  reverse[1] = 'agy';
  const envNoCodex = { PATH: agyOnly };
  assert.match(plan(reverse, { status: 1, extraEnv: envNoCodex }).error, /codex_cli does not support verified read-only/);
  assert.match(plan([...reverse, '--permission', 'read-only-git'], { status: 1, extraEnv: envNoCodex }).error, /read-only-git requires agy/);
});

test('read-only clauses, round/final/blocked rules, and non-Git inside repo rejection', t => {
  const { args, common, dir, cwd, plan, invoke, target } = fixture(t);
  const req = (request, extra = []) => [...args.slice(0, 2), '--request', request, ...args.slice(4), ...extra];
  // agy is accepted in --user-read-only and guarded by directReadOnlyRequest
  assert.equal(plan(req('请让 agy 只读', ['--user-read-only', '请让 agy 只读'])).mode, 'report');
  plan(req('请让 agy 只读复审'), { status: 1 });
  // Negated or question clauses cannot be used as read-only evidence
  plan(req('不要只读审查', ['--user-read-only', '不要只读审查']), { status: 1 });
  plan(req('要只读复审吗？', ['--user-read-only', '要只读复审吗']), { status: 1 });
  // --non-git inside a Git repo is rejected
  plan([...common, '--non-git'], { status: 1, root: cwd });
  // Empty base..target is rejected
  plan([...common, '--base', target, '--target', target], { status: 1 });
  // Round 2 requires --resume or --fresh-reason; --combined requires --final and round <= 3
  const r2 = [...args];
  r2[5] = '2';
  plan(r2, { status: 1 });
  assert.equal(plan([...r2, '--fresh-reason', 'old session lost']).mode, 'report');
  plan([...args, '--combined'], { status: 1 });
  assert.equal(plan([...args, '--final', '--combined']).mode, 'report');
  const r4 = [...args, '--final', '--combined'];
  r4[5] = '4';
  plan(r4, { status: 1 });
  // blocked subcommand validation
  assert.equal(invoke('blocked', ['--target', target, '--reason', 'denied', '--needs-confirmation'], { status: 2 }).status, 'blocked');
  invoke('blocked', ['--target', target], { status: 1 });
  invoke('blocked', ['--target', target, '--reason', 'a', '--reason', 'b'], { status: 1 });
  // --materials-only requires non-Git directory and matching clause
  plan([...common.slice(0, 2), '--request', '仅核查附件材料', '--round', '1', '--non-git', '--materials-only', '仅核查附件材料'], { root: dir });
  plan([...common.slice(0, 2), '--request', '仅核查附件材料', '--round', '1', '--materials-only', '仅核查附件材料', '--base', args[7], '--target', target], { status: 1 });
});

test('dirty worktree preservation, post-run mutation detection, and unsafe-reason guards', t => {
  const { args, cwd, git, plan, run } = fixture(t);
  const relay = [...args, '--permission', 'unrestricted', '--mode', 'relay'];
  // Clean tree cannot use --unsafe-reason
  plan([...args, '--unsafe-reason', 'overlapping edits'], { status: 1 });
  writeFileSync(join(cwd, 'tracked.txt'), 'v1');
  writeFileSync(join(cwd, 'staged.txt'), 's1');
  git('add', 'tracked.txt', 'staged.txt');
  git('commit', '-qm', 'add files');
  const newTarget = git('rev-parse', 'HEAD');
  const baseArgs = [...args.slice(0, 8), '--target', newTarget];
  const relayNew = [...baseArgs, '--permission', 'unrestricted', '--mode', 'relay'];
  // Dirty tracked + staged + untracked
  writeFileSync(join(cwd, 'tracked.txt'), 'dirty');
  writeFileSync(join(cwd, 'staged.txt'), 'staged-dirty');
  git('add', 'staged.txt');
  writeFileSync(join(cwd, 'pending'), 'untracked');
  // Approval denial cannot be disguised as --unsafe-reason, and --preserve-dirty + --unsafe-reason conflict
  plan([...baseArgs, '--unsafe-reason', 'platform approval denied'], { status: 1 });
  plan([...baseArgs, '--preserve-dirty', '--unsafe-reason', 'overlap'], { status: 1 });
  // Report mode with --preserve-dirty rejects unexpected file creation
  const pRep = plan([...baseArgs, '--preserve-dirty']);
  assert.equal(run([...baseArgs, '--preserve-dirty'], pRep.id, { scenario: 'touch', status: 1 }).status, 'failed');
  rmSync(join(cwd, 'changed'));
  // Relay mode detects tampered dirty/staged/untracked files, branch switch, and detach
  const origBranch = git('rev-parse', '--abbrev-ref', 'HEAD');
  for (const scenario of ['mutate-dirty', 'mutate-staged', 'mutate-untracked', 'switch-branch', 'detach']) {
    const p = plan([...relayNew, '--preserve-dirty']);
    assert.equal(run([...relayNew, '--preserve-dirty'], p.id, { scenario, status: 1 }).status, 'failed');
    // Restore worktree state after each scenario
    if (scenario === 'switch-branch') {
      git('checkout', '-q', origBranch);
      git('branch', '-D', 'sneaky');
    } else if (scenario === 'detach') {
      git('checkout', '-q', origBranch);
    } else if (scenario === 'mutate-dirty') {
      writeFileSync(join(cwd, 'tracked.txt'), 'dirty');
    } else if (scenario === 'mutate-staged') {
      writeFileSync(join(cwd, 'staged.txt'), 'staged-dirty');
      git('add', 'staged.txt');
    } else if (scenario === 'mutate-untracked') {
      writeFileSync(join(cwd, 'pending'), 'untracked');
    }
  }
  // Exact commit preserving unrelated dirty changes succeeds
  writeFileSync(join(cwd, 'fix.txt'), 'init');
  git('add', 'fix.txt');
  git('commit', '-qm', 'init fix');
  const t2 = git('rev-parse', 'HEAD');
  const relayClean = [...args.slice(0, 8), '--target', t2, '--permission', 'unrestricted', '--mode', 'relay', '--preserve-dirty'];
  const ok = run(relayClean, plan(relayClean).id, { scenario: 'commit-clean' });
  assert.equal(ok.changed, true);
  assert.equal(ok.unexpected, false);
});

test('programmatic SitePolicy API binds wrapper identity, enforces fixed options, and rejects drift', t => {
  const { args, dir, cwd, entry } = fixture(t);
  const wrapper = join(dir, 'wrapper.mts');
  const transport = join(dir, 'skills', 'agent-review-relay', 'scripts', 'vendor', 'local_cli_transport.mts');
  writeFileSync(wrapper, `import { runCrossReview, POLICY_VERSION } from ${JSON.stringify(entry)};
const policy = {
  version: POLICY_VERSION,
  entry: ${JSON.stringify(wrapper)},
  transport: ${JSON.stringify(transport)},
  permission: 'unrestricted',
  mode: 'auto',
  models: {
    agy: { model: 'sample-agy', effort: 'medium' },
    codex: { model: 'sample-codex', effort: 'medium' },
  },
  messages: {
    scope: 'site scope',
    materials: 'site materials',
    reportAction: 'report {{workspace}} {{reason}}',
    relayAction: 'relay action',
    proposalFocus: 'proposal focus',
    proposalReport: 'proposal report',
    implReport: 'impl report',
    approval: 'approve {{cwd}} {{cli}} {{model}} {{service}} {{context}} {{decision}}',
    context: 'ctx',
    contextProposal: 'ctx-prop',
    contextMaterials: 'ctx-mat',
  },
};
runCrossReview(process.argv.slice(2), policy).catch(e => {
  process.stdout.write(JSON.stringify({ status: 'failed', error: e.message, retry: false }) + '\\n');
  process.exitCode = 1;
});
`);
  const env = { PATH: dir + ':' + process.env.PATH, HOME: dir, TMPDIR: dir, RECORD: join(dir, 'calls'), GIT_CONFIG_NOSYSTEM: '1' };
  const call = (argv, status = 0) => {
    const r = spawnSync(process.execPath, ['--experimental-strip-types', wrapper, ...argv], { cwd, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, status, r.stdout + r.stderr);
    return r.stdout.trim().split('\n').map(x => JSON.parse(x)).at(-1);
  };
  const p = call(['plan', ...args]);
  assert.equal(p.mode, 'relay');
  assert.equal(p.permission, 'unrestricted');
  assert.equal(p.wrapper.realpath, wrapper);
  // Site policy rejects CLI overrides
  call(['plan', ...args, '--mode', 'report'], 1);
  call(['plan', ...args, '--permission', 'read-only'], 1);
  call(['plan', ...args, '--model', 'other'], 1);
  call(['plan', ...args, '--effort', 'high'], 1);
  // Wrapper drift invalidates plan
  writeFileSync(wrapper, '\n// drifted\n', { flag: 'a' });
  call(['run', ...args, '--plan', p.id], 1);
});

function installed(t) {
  const ctx = fixture(t, 'relay.mts');
  const { dir, entry, invoke } = ctx;
  const skills = join(dir, '.agents', 'skills');
  mkdirSync(skills, {recursive:true});
  symlinkSync(join(dir,'skills','agent-review-relay'), join(skills,'agent-review-relay'));
  const scripts = join(skills,'agent-dispatch','scripts');
  mkdirSync(scripts, {recursive:true});
  const transport = join(scripts,'local_cli_transport.mts');
  cpSync(join(skill,'scripts','vendor','local_cli_transport.mts'),transport);
  const folder = join(dir,'.config','agent-review-relay');
  mkdirSync(folder,{recursive:true, mode:0o700});
  const policy = join(folder,'policy.json');
  const settings = {
    version:1, permission:'unrestricted', mode:'auto',
    cliSha256:createHash('sha256').update(readFileSync(entry)).digest('hex'),
    models:{agy:{model:'example-a',effort:'high'},codex:{model:'example-b',effort:'medium'}},
    messages:{
      scope:'Sample workspace', materials:'Sample materials', reportAction:'Report only {{reason}}',
      context:'Sample', contextProposal:'Draft', contextMaterials:'Documents',
      approval:'Confirm {{cli}} {{model}} {{service}} {{cwd}} {{context}} {{decision}}',
    },
  };
  const save = () => writeFileSync(policy,JSON.stringify(settings),{mode:0o600});
  const personal = (args,status=0) => invoke('--profile',args,{status,extraEnv:{AGENT_DISPATCH_LOCAL_CLI:undefined}});
  return {...ctx,policy,settings,save,personal,folder,transport};
}

test('explicit profile preserves both routes and cannot silently replace the public default', t => {
  const {args,common,plan,invoke,save,personal,entry,transport,launches,target}=installed(t);
  personal(['plan',...args],1);
  save();
  assert.equal(plan().permission,'read-only');
  const p=personal(['plan',...args]);
  assert.equal(p.permission,'unrestricted');
  assert.equal(p.mode,'relay');
  assert.equal(p.transport.realpath,transport);
  assert.equal(p.reviewer.model,'example-a');
  assert.equal(p.wrapper.realpath,entry);
  const reverse=args.slice();
  reverse[1]='agy';
  const q=personal(['plan',...reverse]);
  assert.equal(q.reviewer.cli,'codex');
  assert.equal(q.reviewer.model,'example-b');
  for (const [opts,id] of [[args,p.id],[reverse,q.id]]) {
    assert.equal(personal(['run',...opts,'--plan',id]).unexpected,false);
  }
  const proposal=personal(['plan',...common,'--target',target,'--proposal',entry]);
  assert.equal(proposal.mode,'read-only');
  assert.equal(proposal.permission,'unrestricted');
  assert.equal(launches().length,2);
  for (const cmd of ['archive','blocked','name','--profile']) personal([cmd,...args],1);
  plan([...args,'--profile'],{status:1});
  personal(['plan',...args,'--permission','unrestricted'],1);
  invoke('--profile',['plan',...args],{status:1}); // explicit missing transport wins
  assert.ok(invoke('archive',['--help']).usage);
});

test('profile rejects unsafe files, stale plans and unreviewed versions before launch', t => {
  const {save,policy,folder,settings,entry,transport,args,personal,plan,launches,invoke}=installed(t);
  const reject = () => personal(['plan',...args],1);
  save();
  const p=personal(['plan',...args]);
  settings.messages.approval+=' revised';
  save();
  personal(['run',...args,'--plan',p.id],1);
  chmodSync(folder,0o755); reject(); chmodSync(folder,0o700);
  chmodSync(policy,0o644); reject(); chmodSync(policy,0o600);
  chmodSync(transport,0o666); reject(); chmodSync(transport,0o644);
  writeFileSync(policy,'{"private-example":');
  assert.doesNotMatch(reject().error,/private-example/);
  assert.equal(plan().mode,'report');
  assert.equal(invoke('blocked',['--target','test','--reason','denied'],{status:2}).status,'blocked');
  save();
  linkSync(policy,policy+'.link'); reject();
  rmSync(policy); symlinkSync(policy+'.link',policy); reject();
  rmSync(policy); save();
  settings.extra=true; save(); reject(); delete settings.extra;
  settings.messages.relayAction='unexpected'; save(); reject(); delete settings.messages.relayAction;
  settings.models.codex.model=''; save(); reject(); settings.models.codex.model='example-b';
  settings.models.codex.effort='invalid'; save(); reject(); settings.models.codex.effort='medium';
  save();
  writeFileSync(entry,'\n// replacement\n',{flag:'a'});
  assert.match(reject().error,/reviewed Skill/);
  assert.deepEqual(launches(),[]);
});

for (const script of ['review-archive.mts','cross-review.mts']) {
  test('entry verifies '+script+' before evaluation', t => {
    const {dir,invoke}=installed(t);
    const scripts=join(dir,'skills','agent-review-relay','scripts');
    const file=join(scripts,script);
    const reject=()=>script==='review-archive.mts'
      ? invoke('archive',['--help'],{status:1}) : invoke('blocked',['--target','a','--reason','b'],{status:1});
    chmodSync(scripts,0o777); reject(); chmodSync(scripts,0o700);
    writeFileSync(file,"import {writeFileSync} from 'node:fs';writeFileSync('../executed','unexpected');");
    reject();
    assert.ok(!existsSync(join(dir,'executed')));
    rmSync(file); symlinkSync(join(skill,'scripts',script),file); reject();
    rmSync(file); reject();
  });
}

test('worktree binds listed bytes and index only, handles literal paths and first handoff', t => {
  const { dir, cwd, git, common, plan, run, launches } = fixture(t);
  const write = (name, data) => writeFileSync(join(cwd, name), data);
  write('tracked.txt', 'old');
  write('gone', 'remove');
  git('add', '--', 'tracked.txt', 'gone');
  git('commit', '-qm', 'baseline');
  const head = git('rev-parse', 'HEAD');
  write('tracked.txt', 'private draft');
  write('新 *[a].md', 'untracked');
  rmSync(join(cwd, 'gone'));
  const list = join(dir, 'paths.json');
  const names = ['tracked.txt', '新 *[a].md', 'gone'];
  writeFileSync(list, JSON.stringify(names), {mode:0o600});
  const opts = [...common, '--target', head, '--worktree', list];
  plan(opts, {status:1});
  opts.push('--handoff','Check deletion of gone and updated draft.');
  const p = plan(opts);
  assert.equal(p.mode, 'report');
  assert.equal(p.worktree.files[0].sha256, null);
  assert.match(p.command.at(-1), /Check deletion/);
  assert.doesNotMatch(JSON.stringify(p), /private draft/);
  assert.equal(p.target, 'wt:' + head + ':' + createHash('sha256').update(JSON.stringify(p.worktree)).digest('hex'));
  writeFileSync(list, JSON.stringify(names.reverse()));
  write('新 a.md', 'outside scope');
  git('add', '--', '新 a.md');
  assert.equal(plan(opts).id, p.id);
  const r = run(opts, p.id, {scenario:'touch'});
  assert.equal(r.workspaceChanged, true);
  assert.equal(r.unexpected, false);
  assert.equal(r.target, p.target);
  assert.equal(r.head, head);
  assert.deepEqual(r.worktree, p.worktree);
  assert.equal(r.reportedModel, 'sample-model');
  assert.equal(r.reviewer, 'gemini');
  assert.equal(r.round, 1);
  assert.equal(r.reportedEffort, null);
  assert.doesNotMatch(JSON.stringify(r), /新 a.md/);
  write('tracked.txt', 'private DRAFT');
  assert.notEqual(plan(opts).target, p.target);
  run(opts, p.id, {status:1});
  write('tracked.txt', 'private draft');
  git('add', '--', 'tracked.txt');
  run(opts, p.id, {status:1});
  assert.equal(launches().length, 1);
  const q = plan(opts);
  for (const scenario of ['touch','mutate-staged']) {
    assert.equal(run(opts, q.id, {scenario}).unexpected, false);
  }
  run(opts, q.id, {scenario:'mutate-dirty',status:1});
  assert.match(plan([...opts, '--final', '--combined']).target, /^wt:/);
});

test('worktree refuses unsafe lists, links, missing paths and conflicting modes', t => {
  const {dir, cwd, git, common, plan, run, launches} = fixture(t);
  const list = join(dir, 'private.json');
  const file = join(cwd, 'pending');
  writeFileSync(file, 'draft');
  symlinkSync(file, join(cwd,'linked'));
  symlinkSync(dir, join(cwd,'escape'));
  git('add', '--', 'linked');
  git('commit', '-qm', 'tracked link');
  rmSync(join(cwd,'linked'));
  const opts = [...common,'--target',git('rev-parse','HEAD'),'--handoff','Check any deletions','--worktree',list];
  for (const paths of [[], {}, [null], ['../private.json'], [file], ['.git/config'], ['.Git/HEAD'],
    ['missing'], ['linked'], ['escape/private.json'], ['pending','pending'], ['pending','Pending'], ['Pending'], ['pending/../pending']]) {
    writeFileSync(list, JSON.stringify(paths), {mode:0o600});
    plan(opts, {status:1});
  }
  writeFileSync(list, '["pending"]');
  chmodSync(list,0o644);
  plan(opts,{status:1});
  chmodSync(list,0o600);
  const inside = join(cwd,'list.json');
  cpSync(list, inside);
  plan([...opts.slice(0,-1),inside],{status:1});
  for (const extra of [['--base','HEAD'],['--previous','HEAD'],['--preserve-dirty'],['--proposal',file],
    ['--unsafe-reason','conflict'],['--non-git'],['--permission','unrestricted','--mode','relay']]) {
    plan([...opts,...extra],{status:1});
  }
  const p = plan(opts);
  writeFileSync(list, '["list.json"]');
  run(opts,p.id,{status:1});
  assert.equal(launches().length,0);
  writeFileSync(list, '["pending"]');
  run(opts,p.id,{scenario:'mutate-untracked',status:1});
  run(opts,plan(opts).id,{scenario:'stage-only',status:1});
  run(opts,plan(opts).id,{scenario:'detach',status:1});
});

test('both installed routes keep worktree report-only and preserve version metadata', t => {
  const {dir,cwd,save,personal,target,common} = installed(t);
  save();
  const list = join(dir,'list.json');
  writeFileSync(list, '["new.md"]', {mode:0o600});
  writeFileSync(join(cwd,'new.md'), 'draft');
  for (const author of ['codex','agy']) {
    const args = ['--author',author,...common.slice(2),'--target',target,'--worktree',list,'--handoff','new draft'];
    const p = personal(['plan',...args]);
    assert.equal(p.mode,'read-only');
    assert.match(p.command.join(' '),/工作树只读复审/);
    const r = personal(['run',...args,'--plan',p.id]);
    assert.equal(r.reviewer,author === 'agy' ? 'codex' : 'gemini');
    assert.equal(r.target,p.target);
    assert.equal(r.requestedModel,p.reviewer.model);
    assert.equal(r.requestedEffort,p.reviewer.effort);
    assert.equal(r.unexpected,false);
  }
});

function delivery(t, check_argv) {
  const ctx = installed(t);
  const { args, base, target, invoke, run, plan, save } = ctx;
  save();
  const scenarios = ['retry', 'replay'];
  const cases = scenarios.map(id => ({id, action:'ran', passed:true, command:'node test.mjs', observed:id+' passed'}));
  const report = (rows = cases) => 'Review\nRELAY_RESULT '+JSON.stringify({verdict:'pass',scenarios:rows});
  const archive = (cmd, key, input, status=0) => invoke('archive',[cmd,key],{input,status});
  const {review_id:id,summary_id:sid} = archive('init-strict','demo',{base,scenarios,check_argv});
  const flags = ['--delivery',id,...(check_argv ? ['--check-argv',JSON.stringify(check_argv)] : [])];
  const params = [...args,'--permission','unrestricted',...flags];
  const review = (opts=params, result=report(), status=0, extra={}) =>
    run(opts,plan(opts).id,{status,extraEnv:{TEST_RESULT:result},...extra});
  const row = (r,fields={}) => ({
    phase:'impl',round:1,attempt:1,reviewer:'gemini',target,session:r.session,source:r.report,
    receipt_sha256:r.receipt_sha256,delivery_status:'delivered',coverage:'complete',verdict:'pass',
    preservation:'verbatim',findings_counts:{},...fields,
  });
  const record = (r,fields,status) => archive('record',id,row(r,fields),status);
  const publish = (fingerprint,fields={},status) => archive('publish',id,{
    fingerprint,task:'test',body:'sample',author:'codex',final_target:target,required_targets:{impl:target},
    final_verdict:'pass',final_coverage:'complete',...fields,
  },status);
  const gate = (ref='HEAD',status=0,key=id) => invoke('gate',['--delivery',key,'--target',ref],{status});
  return {...ctx,id,sid,archive,flags,params,review,record,publish,gate,cases,report};
}

test('strict pass follows the actual full-range report and exact release commit', t => {
  const {id,sid,archive,flags,params,plan,personal,args,review,record,publish,gate,git,base,target,dir} =
    delivery(t,['node','-e','process.stdout.write("ok")']);
  assert.equal(personal(['plan',...args,...flags]).mode,'read-only');
  assert.equal(plan(params).mode,'report');
  assert.ok(plan(params).approval.includes('process.stdout'));
  for (const extra of [['--mode','relay'],['--resume',session],['--preserve-dirty']]) plan([...params,...extra],{status:1});
  plan([...args,...flags],{status:1});
  plan(params.slice(0,-2),{status:1});
  plan([...params.slice(0,-1),'["true"]'],{status:1});
  assert.equal(gate('HEAD',1).error,'strict_approval_required');
  const r=review();
  assert.equal(r.machine.stdout,createHash('sha256').update('ok').digest('hex'));
  for (const bad of [{session:'wrong'},{target:base},{preservation:'redacted',note:'omitted'}])
    record(r,bad,1);
  const {fingerprint}=record(r);
  assert.equal(record(r).fingerprint,fingerprint);
  assert.equal(record(r,{attempt:2},1).error,'delivery_receipt_mismatch');
  assert.equal(publish(fingerprint,{author:'mixed'},1).error,'delivery_author_mismatch');
  const {main}=publish(fingerprint);
  assert.equal(archive('verify-summary',sid).status,'archived');
  assert.equal(gate().target,target);
  assert.equal(gate(base,1).error,'unreviewed_release');
  gate(target.slice(0,8),1);
  git('commit','--allow-empty','-qm','later');
  assert.equal(gate('HEAD',1).error,'unreviewed_release');
  assert.equal(gate(target).target,target);
  assert.equal(archive('verify',id).status,'archived');
  const file=join(dir,'.agents','reviews','worktree','evidence',id,'receipts',r.receipt_sha256+'.json');
  assert.ok(main.includes(id));
  writeFileSync(file,'{}');
  assert.equal(gate(target,1).error,'delivery_receipt_mismatch');
  archive('recover',id,undefined,1);
});

test('strict review keeps failed evidence but never turns a comparison into approval', t => {
  const {cases,report,review,record,publish,gate,params}=delivery(t);
  let event;
  for (const bad of [raw,report()+ '\n'+report(),report(cases.slice(1)),report([cases[0],cases[0]]),
    ...[{action:'compared'},{action:'unverified'},{passed:false},{observed:' '},{command:''}].map(
      fields=>report([{...cases[0],...fields},cases[1]]))]) {
    review(params,bad,1,{inspect:events=>{event=events.at(-2);}});
    assert.equal(event.strict_pass_eligible,false);
    assert.equal(event.receipt_sha256,undefined);
  }
  const failed=record(event,{verdict:'needs_changes',coverage:'limited'});
  const retry=[...params]; retry[5]='2';
  assert.equal(review(retry,report(),1).error,'fresh_session_required');
  const r=review(retry,report(),0,{extraEnv:{TEST_RESULT:report(),TEST_SESSION:'33333333-3333-4333-8333-333333333333'}});
  assert.notEqual(r.session,event.session);
  const ok=record(r,{round:2});
  assert.notEqual(ok.fingerprint,failed.fingerprint);
  publish(ok.fingerprint);
  assert.equal(gate().status,'approved');
  record(r,{round:3,receipt_sha256:undefined,verdict:'needs_changes'});
  gate('HEAD',1);
});

test('strict batches require combined final, original baseline and a real receipt', t => {
  const {git,base,target,params,review,record,publish,plan,gate,archive,id}=delivery(t);
  const {review_id:ordinary}=archive('init','ordinary');
  gate('HEAD',1,ordinary);
  const r=review();
  for (const phase of ['batch1','batch2']) {
    const {fingerprint}=record(r,{phase,receipt_sha256:undefined,session:null});
    if (phase==='batch2') {
      const req={batch1:target,batch2:target};
      assert.equal(publish(fingerprint,{required_targets:req},1).error,'strict_receipt_required');
      plan(params,{status:1});
      const final=review([...params,'--final','--combined']);
      const done=record(final,{phase:'combined-final'});
      publish(done.fingerprint,{required_targets:{...req,'combined-final':target}});
      assert.equal(gate().target,target);
    }
  }
  git('commit','--allow-empty','-qm','another');
  const narrower=params.map(arg=>arg===base?target:arg===target?git('rev-parse','HEAD'):arg);
  narrower[5]='2'; // A valid new round isolates the narrowed range.
  assert.equal(plan([...narrower,'--final','--combined'],{status:1}).error,'delivery_scope_mismatch');
  archive('init-strict','bad',{base,scenarios:['one','one']},1);
  archive('init-strict','bad',{base:target.slice(0,7),scenarios:['one']},1);
  archive('verify',id);
});

test('strict machine checks run only after approval, retain the report and fail closed', t => {
  for (const code of ['process.exit(1)', 'require("fs").writeFileSync("dirty","")']) {
    const {params,report,review,record,publish,gate,cwd}=delivery(t,['node','-e',code]);
    let received;
    const result=review(params,report(),1,{inspect:events=>{received=events.at(-2);}});
    assert.equal(result.error,code.includes('dirty')?'workspace_changed':'delivery_check_failed');
    assert.equal(existsSync(join(cwd,'dirty')),code.includes('dirty'));
    assert.equal(received.receipt_sha256,undefined);
    const {fingerprint}=record(received);
    assert.equal(publish(fingerprint,{},1).error,'strict_receipt_required');
    gate('HEAD',1);
  }
});
