// Single entry for the installed Skill. No policy discovery in the reviewed tree.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entry = realpathSync(fileURLToPath(import.meta.url));
const pins = {
  'cross-review.mts': '5eca72c1264e2c1911ee78000b17974d6f91f4d45cf579d40a36d924a9639bc8',
  'review-archive.mts': 'cb76999352f29387e771fd2684f22116d5fc478189f390138ce16d4511a2ed11',
};

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function trusted(path: string, file = false) {
  const st = lstatSync(path);
  const stickyRoot = !file && st.uid === 0 && (st.mode & 0o1000) !== 0;
  check((file ? st.isFile() && st.nlink === 1 : st.isDirectory()) &&
    (st.uid === process.getuid?.() || st.uid === 0) && (stickyRoot || !(st.mode & 0o022)),
    'Untrusted owner, type or permissions in the installation path');
}

function parents(dir: string) {
  for (;;) {
    trusted(dir);
    if (dirname(dir) === dir) return;
    dir = dirname(dir);
  }
}

function digest(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function core(name: keyof typeof pins) {
  parents(dirname(entry));
  trusted(entry, true);
  const path = join(dirname(entry), name);
  trusted(path, true);
  check(digest(path) === pins[name], 'Skill integrity check failed. Verify the installed release.');
  return pathToFileURL(path).href;
}

// The installation may be a user-owned symlink. Verify both sides.
function installation(home: string, name: string) {
  for (const folder of ['.agents/skills', '.gemini/config/skills']) {
    const link = join(home, folder, name);
    const st = lstatSync(link, { throwIfNoEntry: false });
    if (!st) continue;
    parents(dirname(link));
    check(!st.isSymbolicLink() || st.uid === process.getuid?.(), 'Untrusted Skill link');
    const root = realpathSync(link);
    parents(root);
    return root;
  }
  throw new Error('Missing installed Skill: ' + name);
}

function transport(home: string) {
  const override = process.env.AGENT_DISPATCH_LOCAL_CLI;
  if (override !== undefined) {
    check(isAbsolute(override.trim()), 'AGENT_DISPATCH_LOCAL_CLI must be absolute');
    try {
      const path = realpathSync(override.trim());
      parents(dirname(path));
      trusted(path, true);
      return path;
    } catch {
      throw new Error('Invalid or untrusted AGENT_DISPATCH_LOCAL_CLI');
    }
  }
  const scripts = join(installation(home, 'agent-dispatch'), 'scripts');
  trusted(scripts);
  const path = join(scripts, 'local_cli_transport.mts');
  trusted(path, true);
  return path;
}

// The profile supplies the user's scope and approval text. Keep the review
// procedure and response contract in the Skill, independent of that authority.
const procedure = {
  relayAction: '在用户任务内，明确且无方向争议的缺陷直接修复、验证，精确 git add 本轮路径或 hunks，核对暂存 diff 后本地 git commit。审查报告或方案文档仅可修正文档本身明确缺陷，不得借此提前编写业务实现或扩大到业务改造。无缺陷则不改。',
  proposalFocus: '当前为方案复审阶段（尚未进入实现）：先质疑出发点、问题定义与方向是否成立，独立对照真实源码、配置、日志、数据库、调用链及外部资料核查方案前提、契约、边界条件、失败路径、二阶影响、最小可行性与验证计划，主动寻找能推翻方案的反例。严禁提前编写业务实现代码或修改仓库文件，不得以方案复审替代后续实现与证据复审。',
  proposalReport: '权限受阻暂停对应步骤，报告原因和所需权限。中文报告列出结论（通过 / 修订后再审 / 需用户裁决）、严重度、触发条件、影响、代码或反例证据、方案修订建议与未验证假设。关键前提存在足以改变结论的证据缺口时，标记 limited，说明最小补核条件，本轮不得判为通过。直接在最终答复返回非空报告，由调用方归档原文。',
  implReport: '权限受阻暂停对应步骤，报告原因和所需权限。中文报告列出结论、严重度、触发条件、影响、代码证据、修复及新提交、验证结果与未验证项。直接在最终答复返回非空报告，由调用方归档原文。',
};

function profile() {
  const home = realpathSync(homedir());
  check(entry === join(installation(home, 'agent-review-relay'), 'scripts', 'relay.mts'),
    'Use the reviewed user installation for --profile');
  const dir = join(home, '.config', 'agent-review-relay');
  parents(dirname(dir));
  const parent = lstatSync(dir);
  const uid = process.getuid?.();
  check(uid !== undefined && parent.isDirectory() && parent.uid === uid &&
    (parent.mode & 0o7777) === 0o700, 'Expected a private 0700 profile directory');
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const fd = openSync(join(dir, 'policy.json'), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  let settings;
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.uid === uid && st.nlink === 1 && (st.mode & 0o7777) === 0o600,
      'Expected a private single-link 0600 profile');
    try {
      settings = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      throw new Error('Invalid profile JSON');
    }
  } finally {
    closeSync(fd);
  }
  const keys = ['version', 'permission', 'mode', 'models', 'messages', 'cliSha256'];
  check(settings && typeof settings === 'object' && Object.keys(settings).length === keys.length &&
    keys.every(k => Object.hasOwn(settings, k)), 'Unexpected profile fields');
  const { cliSha256, messages, ...policy } = settings;
  check(cliSha256 === digest(entry), 'Profile does not match the reviewed Skill version');
  check(policy.models && typeof policy.models === 'object' &&
    ['agy', 'codex'].every(k => Object.hasOwn(policy.models, k) &&
      typeof policy.models[k]?.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9_./:@+-]*$/.test(policy.models[k].model) &&
      typeof policy.models[k]?.effort === 'string' && /^(none|minimal|low|medium|high|xhigh|max)$/.test(policy.models[k].effort)),
    'Invalid profile models');
  check(messages && typeof messages === 'object' && !Array.isArray(messages) && !Object.keys(procedure).some(k => Object.hasOwn(messages, k)),
    'Unexpected profile message fields');
  return { ...policy, messages: { ...messages, ...procedure }, entry, transport: transport(home) };
}

try {
  const args = process.argv.slice(2);
  if (args[0] === 'archive' || args[0] === 'gate') {
    check(!args.includes('--profile'), 'Archive does not accept --profile');
    const url = core('review-archive.mts');
    const { runArchive } = await import(url);
    await runArchive(args[0] === 'gate' ? args : args.slice(1));
  } else {
    const personal = args[0] === '--profile';
    if (personal) {
      args.shift();
      check(args[0] === 'plan' || args[0] === 'run', 'Use --profile plan or --profile run');
    }
    const url = core('cross-review.mts');
    const policy = personal ? profile() : undefined;
    const { runCrossReview } = await import(url);
    const { openDelivery } = await import(core('review-archive.mts'));
    await runCrossReview(args, policy, openDelivery);
  }
} catch (error) {
  process.stdout.write(JSON.stringify({ status: 'failed', error: (error as Error).message, retry: false }) + '\n');
  process.exitCode = 1;
}
