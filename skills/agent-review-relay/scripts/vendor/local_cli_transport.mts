#!/usr/bin/env node
// Host-local synchronous CLI transport for agent-dispatch (agy_cli / codex_cli).
// Handles command building, permission-profile binding, process execution,
// JSONL stream parsing, strict native UUID resume, 0600 private output files,
// and bounded diagnostics ONLY. Contains zero review policy or Git logic.

import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export type LocalCliAgent = 'agy_cli' | 'codex_cli';
export type PermissionProfile = 'read-only' | 'read-only-git' | 'unrestricted';

export type BuildCommandOptions = {
  agent: LocalCliAgent;
  prompt: string;
  permissionProfile?: PermissionProfile;
  model?: string;
  effort?: string;
  resume?: string;
  nonGit?: boolean;
  reportPlaceholder?: string;
};

export type RunCommandOptions = BuildCommandOptions & {
  cwd: string;
  expectedCommand?: string[];
  reportDirPrefix?: string;
  onStarted?: (info: { session: string; reportedModel: string | null }) => void;
};

export type CliDiagnostic = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  terminal: 'missing' | 'success' | 'failure';
  responseType: string;
  responseBytes: number | null;
  problems: string[];
};

export type RunCommandResult =
  | {
      ok: true;
      session: string;
      reportedModel: string | null;
      cliVersion: string | null;
      reportPath: string;
      reportDir: string;
      responseBytes: number;
    }
  | {
      ok: false;
      error: string;
      session: string | null;
      cliVersion: string | null;
      reportDir: string;
      diagnostic: CliDiagnostic;
      retry: false;
    };

export const DEFAULT_REPORT_PLACEHOLDER = '<private-report>';
export const RE_NATIVE_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Only agy versions with empirically verified write-denial (write_file, edit_file,
// run_command actively denied across fresh, resumed read-only, and read-only resume
// of a previously unrestricted session) are permitted in read-only mode.
export const VERIFIED_AGY_READ_ONLY_VERSIONS = new Set(['1.6.4']);

// read-only-git depends on OS terminal sandboxing (Seatbelt write denial) and
// empirically verified per-slot regex enforcement, so it is gated by both
// platform and agy version.
export const VERIFIED_AGY_READ_ONLY_GIT_PLATFORMS = new Set<NodeJS.Platform>(['darwin']);
export const VERIFIED_AGY_READ_ONLY_GIT_VERSIONS = new Set(['1.6.4']);

// Hard upper bound on whitespace-separated tokens for `git <subcmd> [args...]`.
// Any command with >= AGY_READ_ONLY_GIT_MAX_TOKENS + 1 tokens is explicitly denied.
export const AGY_READ_ONLY_GIT_MAX_TOKENS = 8;

// Per-subcommand positive flag allowlist (no `=` flags; avoids cross-subcommand
// short-option hazards such as `git blame -S <revs-file>`).
export const AGY_READ_ONLY_GIT_SUBCOMMAND_FLAGS = {
  status: ['--short', '-s', '--porcelain', '--no-renames', '--'],
  diff: [
    '--stat',
    '--shortstat',
    '--numstat',
    '--name-only',
    '--name-status',
    '--cached',
    '--staged',
    '--patch',
    '-p',
    '--no-patch',
    '-s',
    '-S',
    '-G',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--',
  ],
  log: [
    '-n',
    '--oneline',
    '--stat',
    '--shortstat',
    '--numstat',
    '--name-only',
    '--name-status',
    '--patch',
    '-p',
    '--no-patch',
    '-s',
    '--no-merges',
    '--first-parent',
    '--reverse',
    '-S',
    '-G',
    '-L',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--',
  ],
  show: [
    '--stat',
    '--shortstat',
    '--numstat',
    '--name-only',
    '--name-status',
    '--oneline',
    '--patch',
    '-p',
    '--no-patch',
    '-s',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--',
  ],
  'rev-parse': ['--verify', '--abbrev-ref', '--short', '--show-toplevel', '--'],
  'merge-base': ['--is-ancestor', '--all', '--'],
  'rev-list': ['-n', '--count', '--first-parent', '--no-merges', '--reverse', '--oneline', '--'],
  'diff-tree': [
    '--no-commit-id',
    '-r',
    '--root',
    '--stat',
    '--shortstat',
    '--numstat',
    '--name-only',
    '--name-status',
    '--patch',
    '-p',
    '--no-patch',
    '-s',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--',
  ],
  'show-ref': ['--heads', '--branches', '--tags', '--verify', '-s', '--'],
  blame: ['-L', '-n', '-p', '-s', '--porcelain', '--'],
} as const;

export type AgyReadOnlyGitSubcommand = keyof typeof AGY_READ_ONLY_GIT_SUBCOMMAND_FLAGS;
export const AGY_READ_ONLY_GIT_SUBCOMMANDS = Object.keys(
  AGY_READ_ONLY_GIT_SUBCOMMAND_FLAGS
) as readonly AgyReadOnlyGitSubcommand[];

// Rejects absolute paths, home-relative paths, parent-directory traversals, and
// rev:/abs, rev:~, rev:.. specs while keeping commit ranges (base..target) and
// repo-relative paths (src/a.ts, HEAD:src/a.ts, 1,20:src/a.ts).
export const AGY_READ_ONLY_GIT_UNSAFE_POSITIONAL_REGEX =
  '(/.*|~.*|\\.\\.|.*\\.\\./.*|.*/\\.\\.|.*:/.*|.*:~.*|.*:\\.\\.)';

// Environment variables that can redirect repository boundaries or inject Git
// configuration / external command execution. Checked fail-closed on parent env.
// Note: host runtimes such as Codex CLI inject GIT_CONFIG_COUNT / GIT_CONFIG_KEY_* /
// GIT_CONFIG_VALUE_* for HTTPS credential helpers; those are stripped from the child
// environment in read-only-git rather than failing parent invocation.
export const GIT_ENV_OVERRIDE_BLOCKLIST = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_SSH_COMMAND',
] as const;

const RE_GIT_INDEXED_CONFIG_ENV = /^GIT_CONFIG_(?:COUNT|(?:KEY|VALUE)_\d+)$/;

function buildSanitizedReadOnlyGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (RE_GIT_INDEXED_CONFIG_ENV.test(key)) continue;
    env[key] = value;
  }
  return env;
}

export const AGY_READ_ONLY_SETTINGS = JSON.stringify({
  enableTerminalSandbox: true,
  allowNonWorkspaceAccess: false,
  permissions: {
    deny: [
      'write_file(*)',
      'edit_file(*)',
      'command(*)',
      'unsandboxed(*)',
      'mcp(*)',
      'subagent(*)',
    ],
  },
});

export const AGY_UNRESTRICTED_SETTINGS = JSON.stringify({
  enableTerminalSandbox: false,
  allowNonWorkspaceAccess: true,
});

function escapeRegexLiteral(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function escapeCharClassChar(ch: string): string {
  return ch.replace(/[\\\]^-]/gu, '\\$&');
}

type TrieNode = {
  terminal?: boolean;
  children: Map<string, TrieNode>;
};

// Deterministically builds an RE2-compatible regex matching any non-empty token
// strictly NOT in `words` (uses only char classes, alternation, grouping, `?`, `.+`, `.*`).
export function buildWordComplementRegex(words: readonly string[]): string {
  if (words.length === 0) return '.+';
  const root: TrieNode = { children: new Map() };
  for (const word of words) {
    check(word.length > 0, 'complement regex word cannot be empty');
    let node = root;
    for (const ch of word) {
      let next = node.children.get(ch);
      if (!next) {
        next = { children: new Map() };
        node.children.set(ch, next);
      }
      node = next;
    }
    node.terminal = true;
  }

  function render(node: TrieNode): string {
    const chars = [...node.children.keys()].sort();
    if (chars.length === 0) return '.+';
    const alts: string[] = [];
    const cls = chars.map(escapeCharClassChar).join('');
    alts.push(`[^${cls}].*`);
    for (const ch of chars) {
      const child = node.children.get(ch)!;
      const lit = escapeRegexLiteral(ch);
      const sub = render(child);
      if (child.terminal) {
        alts.push(`${lit}(${sub})`);
      } else {
        alts.push(`${lit}(${sub})?`);
      }
    }
    return alts.join('|');
  }

  return `(${render(root)})`;
}

// Matches bare `-` and any `-...` flag token strictly NOT in `safeFlags`.
export function buildFlagComplementRegex(safeFlags: readonly string[]): string {
  const suffixes = safeFlags.map((flag) => {
    check(flag.startsWith('-') && flag.length >= 2, `invalid safe git flag: ${flag}`);
    return flag.slice(1);
  });
  return `(-|-${buildWordComplementRegex(suffixes)})`;
}

function collectReadOnlyGitDeniedWriteDirs(extraDirs?: readonly string[]): string[] {
  const dirs = new Set<string>(['/tmp', '/private/tmp']);
  const rawTmp = tmpdir().replace(/\/+$/u, '');
  if (rawTmp && rawTmp !== '/') {
    dirs.add(rawTmp);
    try {
      const realTmp = realpathSync(rawTmp).replace(/\/+$/u, '');
      if (realTmp && realTmp !== '/') dirs.add(realTmp);
    } catch {
      // Fall back to /tmp and /private/tmp if tmpdir cannot be resolved.
    }
  }
  if (extraDirs) {
    for (const dir of extraDirs) {
      const norm = dir.replace(/\/+$/u, '');
      if (norm && norm !== '/') dirs.add(norm);
    }
  }
  return [...dirs];
}

export function buildAgyReadOnlyGitSettings(options?: { extraDeniedWriteDirs?: readonly string[] }): string {
  const notGit = buildWordComplementRegex(['git']);
  const notSub = buildWordComplementRegex(AGY_READ_ONLY_GIT_SUBCOMMANDS);
  const lengthCapPrefix = ['git', ...Array(AGY_READ_ONLY_GIT_MAX_TOKENS).fill('.*')].join(' ');

  const deny: string[] = [
    'write_file(*)',
    ...collectReadOnlyGitDeniedWriteDirs(options?.extraDeniedWriteDirs).map((dir) => `write_file(${dir})`),
    'unsandboxed(*)',
    'mcp(*)',
    'execute_url(*)',
    'read_url(*)',
    `command(regex:${notGit})`,
    `command(regex:git ${notSub})`,
    `command(regex:${lengthCapPrefix})`,
  ];

  // Positional path-escape denial across argument slots 3..MAX_TOKENS.
  for (let slot = 3; slot <= AGY_READ_ONLY_GIT_MAX_TOKENS; slot++) {
    const prefix = ['git', ...Array(slot - 2).fill('.*')].join(' ');
    deny.push(`command(regex:${prefix} ${AGY_READ_ONLY_GIT_UNSAFE_POSITIONAL_REGEX})`);
  }

  // Per-subcommand positive flag allowlist complement across argument slots 3..MAX_TOKENS.
  for (const subcmd of AGY_READ_ONLY_GIT_SUBCOMMANDS) {
    const badFlag = buildFlagComplementRegex(AGY_READ_ONLY_GIT_SUBCOMMAND_FLAGS[subcmd]);
    for (let slot = 3; slot <= AGY_READ_ONLY_GIT_MAX_TOKENS; slot++) {
      const prefix = ['git', subcmd, ...Array(slot - 3).fill('.*')].join(' ');
      deny.push(`command(regex:${prefix} ${badFlag})`);
    }
  }

  return JSON.stringify({
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    toolPermission: 'request-review',
    permissions: {
      allow: AGY_READ_ONLY_GIT_SUBCOMMANDS.map((subcmd) => `command(git ${subcmd})`),
      deny,
    },
  });
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function checkOptionalToken(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  check(typeof value === 'string' && value.trim().length > 0, `参数 ${name} 不能为空`);
  return value.trim();
}

function checkOptionalUuid(value: string | undefined): string | undefined {
  const token = checkOptionalToken(value, 'resume');
  if (token === undefined) return undefined;
  check(RE_NATIVE_UUID.test(token), 'resume 需填写精确原生会话 UUID');
  return token;
}

function probeAgyVersion(profile: 'read-only' | 'read-only-git'): string {
  let version = '';
  try {
    version = execFileSync('agy', ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new Error(`无法探测本机 agy 版本，${profile} 档位 fail-closed 拒绝启动`);
  }
  return version;
}

function verifyAgyReadOnlyVersion(): string {
  const version = probeAgyVersion('read-only');
  check(
    VERIFIED_AGY_READ_ONLY_VERSIONS.has(version),
    `本机 agy 版本 ${version || '<unknown>'} 尚未通过 read-only 对抗写入拦截实测（已验证版本：${[...VERIFIED_AGY_READ_ONLY_VERSIONS].join(', ')}），fail-closed 拒绝启动`
  );
  return version;
}

export function verifyAgyReadOnlyGitSupport(platform: NodeJS.Platform = process.platform): string {
  check(
    VERIFIED_AGY_READ_ONLY_GIT_PLATFORMS.has(platform),
    `当前平台 ${platform} 尚未通过 read-only-git OS 沙箱与参数拦截实测（已验证平台：${[...VERIFIED_AGY_READ_ONLY_GIT_PLATFORMS].join(', ')}），fail-closed 拒绝启动`
  );
  const version = probeAgyVersion('read-only-git');
  check(
    VERIFIED_AGY_READ_ONLY_GIT_VERSIONS.has(version),
    `本机 agy 版本 ${version || '<unknown>'} 尚未通过 read-only-git 对抗实测（已验证版本：${[...VERIFIED_AGY_READ_ONLY_GIT_VERSIONS].join(', ')}），fail-closed 拒绝启动`
  );
  return version;
}

function verifyReadOnlyGitWorktreeAndEnv(cwd: string): NodeJS.ProcessEnv {
  const activeOverrides = GIT_ENV_OVERRIDE_BLOCKLIST.filter((key) => {
    const val = process.env[key];
    return typeof val === 'string' && val.length > 0;
  });
  check(
    activeOverrides.length === 0,
    `检测到覆盖 Git 仓库或执行配置的环境变量（${activeOverrides.join(', ')}），read-only-git fail-closed 拒绝启动`
  );
  const childEnv = buildSanitizedReadOnlyGitEnv(process.env);
  const realCwd = realpathSync(cwd);
  let toplevel = '';
  try {
    toplevel = execFileSync('git', ['--no-optional-locks', '-C', realCwd, 'rev-parse', '--show-toplevel'], {
      env: childEnv,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replace(/\r?\n$/u, '');
  } catch {
    throw new Error(`read-only-git 仅限真实 Git 工作树根目录运行，无法确认仓库边界：${cwd}`);
  }
  check(
    toplevel.length > 0 && realpathSync(toplevel) === realCwd,
    `read-only-git 必须从实际 Git 工作树根目录运行，禁止从子目录误读父仓：${cwd}`
  );
  return childEnv;
}

function writePrivateReport(reportPath: string, content: string): void {
  const fd = openSync(reportPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const buf = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

function tightenPrivateRegularFile(reportPath: string): { present: boolean; safe: boolean } {
  const st = lstatSync(reportPath, { throwIfNoEntry: false });
  if (!st) return { present: false, safe: true };
  if (!st.isFile() || st.nlink !== 1) return { present: true, safe: false };
  const fd = openSync(reportPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || fst.nlink !== 1) {
      return { present: true, safe: false };
    }
    fchmodSync(fd, 0o600);
    return { present: true, safe: true };
  } finally {
    closeSync(fd);
  }
}

function readAndSecureReport(reportPath: string): { status: 'missing' | 'unsafe' | 'ok'; content?: string } {
  const st = lstatSync(reportPath, { throwIfNoEntry: false });
  if (!st) return { status: 'missing' };
  if (!st.isFile() || st.nlink !== 1) return { status: 'unsafe' };
  let fd: number;
  try {
    fd = openSync(reportPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' ? { status: 'missing' } : { status: 'unsafe' };
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || fst.nlink !== 1) {
      return { status: 'unsafe' };
    }
    fchmodSync(fd, 0o600);
    const content = readFileSync(fd, 'utf8');
    return { status: 'ok', content };
  } finally {
    closeSync(fd);
  }
}

export function buildCliCommand(options: BuildCommandOptions): string[] {
  const { agent, prompt, nonGit = false } = options;
  check(agent === 'agy_cli' || agent === 'codex_cli', `不支持的本地 CLI 目标：${String(agent)}`);
  check(typeof prompt === 'string' && prompt.trim().length > 0, 'prompt 不能为空');

  const profile: PermissionProfile = options.permissionProfile ?? 'read-only';
  check(
    profile === 'read-only' || profile === 'read-only-git' || profile === 'unrestricted',
    `不支持的权限档位：${String(profile)}`
  );
  check(!(profile === 'read-only-git' && nonGit), 'read-only-git 档位不能与 --non-git 同时使用');

  const model = checkOptionalToken(options.model, 'model');
  const effort = checkOptionalToken(options.effort, 'effort');
  const resume = checkOptionalUuid(options.resume);
  const placeholder = checkOptionalToken(options.reportPlaceholder, 'reportPlaceholder') ?? DEFAULT_REPORT_PLACEHOLDER;

  if (agent === 'agy_cli') {
    if (profile === 'read-only' || profile === 'read-only-git') {
      return [
        'agy',
        ...(resume ? ['--conversation', resume] : []),
        ...(model ? ['--model', model] : []),
        ...(effort ? ['--effort', effort] : []),
        '--mode',
        'plan',
        '--sandbox',
        '--settings',
        profile === 'read-only' ? AGY_READ_ONLY_SETTINGS : buildAgyReadOnlyGitSettings(),
        '--output-format',
        'stream-json',
        '-p',
        prompt,
      ];
    }
    return [
      'agy',
      ...(resume ? ['--conversation', resume] : []),
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      '--mode',
      // Auto mode enables terminal sandboxing by default.
      'accept-edits',
      '--dangerously-skip-permissions',
      '--settings',
      AGY_UNRESTRICTED_SETTINGS,
      '--output-format',
      'stream-json',
      '-p',
      prompt,
    ];
  }

  // codex_cli: fail closed on read-only / read-only-git until live adversarial
  // write-denial verification succeeds for both fresh and resumed sessions
  // (including resuming a previously unrestricted session).
  if (profile === 'read-only' || profile === 'read-only-git') {
    throw new Error(
      `codex_cli ${profile} 档位已 fail-closed 禁用：尚未完成新建与续接（含续接原 unrestricted 会话）的真实对抗写入拦截实测，禁止假定只读生效`
    );
  }

  return [
    'codex',
    'exec',
    ...(model ? ['--model', model] : []),
    ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    // The root --search flag is not forwarded to codex exec (including resume).
    '-c',
    'web_search="live"',
    '--dangerously-bypass-approvals-and-sandbox',
    '--json',
    '--output-last-message',
    placeholder,
    ...(nonGit ? ['--skip-git-repo-check'] : []),
    ...(resume ? ['resume', resume] : []),
    prompt,
  ];
}

export async function runCliCommand(options: RunCommandOptions): Promise<RunCommandResult> {
  check(typeof options.cwd === 'string' && options.cwd.trim().length > 0, 'cwd 不能为空');
  const cwdStat = statSync(options.cwd, { throwIfNoEntry: false });
  check(cwdStat?.isDirectory(), `cwd 不存在或不是目录：${options.cwd}`);

  const profile: PermissionProfile = options.permissionProfile ?? 'read-only';
  // Always rebuild authoritative argv from structured options + permissionProfile so
  // precomputed commands can never bypass permission-profile enforcement.
  const authoritative = buildCliCommand(options);
  if (options.expectedCommand !== undefined) {
    const expected = options.expectedCommand;
    const same =
      Array.isArray(expected) &&
      expected.length === authoritative.length &&
      expected.every((value, index) => value === authoritative[index]);
    check(same, '预计算命令与当前权限档位/参数重建结果不一致，拒绝执行');
  }

  let cliVersion: string | null = null;
  let spawnEnv: NodeJS.ProcessEnv | undefined;
  if (options.agent === 'agy_cli' && profile === 'read-only') {
    cliVersion = verifyAgyReadOnlyVersion();
  } else if (options.agent === 'agy_cli' && profile === 'read-only-git') {
    spawnEnv = verifyReadOnlyGitWorktreeAndEnv(options.cwd);
    cliVersion = verifyAgyReadOnlyGitSupport();
  }

  const placeholder =
    checkOptionalToken(options.reportPlaceholder, 'reportPlaceholder') ?? DEFAULT_REPORT_PLACEHOLDER;
  const reportDir = mkdtempSync(join(tmpdir(), options.reportDirPrefix ?? 'agent-dispatch-cli-'));
  const reportPath = join(reportDir, 'review.md');
  const [cli, ...args] = authoritative;
  const gemini = options.agent === 'agy_cli';
  if (!gemini) {
    const outFlagIndex = args.indexOf('--output-last-message');
    check(outFlagIndex !== -1 && args[outFlagIndex + 1] === placeholder, '缺少 --output-last-message 占位参数');
    args[outFlagIndex + 1] = reportPath;
  }

  let spawnError: string | undefined;
  let exitSignal: NodeJS.Signals | null = null;
  // Native CLI stderr may contain request context; suppress stderr and return bounded structured diagnostics only.
  const child = spawn(cli, args, {
    cwd: options.cwd,
    ...(spawnEnv ? { env: spawnEnv } : {}),
    shell: false,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      spawnError = error.message;
      resolve(null);
    });
    child.once('close', (code, signal) => {
      exitSignal = signal;
      resolve(code);
    });
  });

  // Drain all stdout events, including after an invalid event. Never print partial model output.
  let session: string | undefined;
  let reportedModel: string | null = null;
  let response: unknown;
  let terminal: 'missing' | 'success' | 'failure' = 'missing';
  const problems = new Set<string>();
  let completed = false;
  const resume = checkOptionalUuid(options.resume);

  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      const tag = gemini ? event.event : event.type;
      if (typeof tag !== 'string' || !tag) problems.add('缺少事件类型');
      if (completed) problems.add('终态后仍有事件');
      if (tag === (gemini ? 'init' : 'thread.started')) {
        const next = gemini ? event.conversation_id : event.thread_id;
        if (
          session ||
          typeof next !== 'string' ||
          !RE_NATIVE_UUID.test(next) ||
          (resume && next.toLowerCase() !== resume.toLowerCase())
        ) {
          problems.add('会话 ID 异常或不匹配');
        } else {
          session = next;
          reportedModel = gemini ? (typeof event.init?.model === 'string' ? event.init.model : null) : null;
          options.onStarted?.({ session, reportedModel });
        }
      }
      if (gemini && tag === 'result') {
        const result = event.result;
        const ok = result?.status === 'SUCCESS';
        const resultConvId = result?.conversation_id;
        const convMismatch =
          resultConvId !== undefined &&
          (typeof resultConvId !== 'string' || !session || resultConvId.toLowerCase() !== session.toLowerCase());
        if (!ok || convMismatch) {
          problems.add('结果状态或会话不符');
        }
        if (!completed) {
          terminal = ok ? 'success' : 'failure';
          response = result?.response;
        } else if (!ok) {
          terminal = 'failure';
        }
        completed = true;
      }
      if (!gemini && tag === 'turn.completed') {
        completed = true;
        if (terminal === 'missing') terminal = 'success';
      }
      if (!gemini && tag === 'turn.failed') terminal = 'failure';
      if (['error', 'turn.failed'].includes(tag)) problems.add(`收到 ${tag} 事件`);
    } catch {
      problems.add('stdout 非法 JSON');
    }
  }

  const code = await exit;
  if (spawnError) problems.add(`启动失败(${spawnError})`);
  if (exitSignal) problems.add(`信号 ${exitSignal}`);
  if (!session) problems.add('缺少会话启动事件');
  if (!completed) problems.add('缺少完成事件');

  let cleanExit = code === 0 && problems.size === 0;
  if (!gemini) {
    if (cleanExit) {
      const readRes = readAndSecureReport(reportPath);
      if (readRes.status === 'unsafe') {
        problems.add('输出报告不是受限普通文件');
        cleanExit = false;
      } else if (readRes.status === 'ok') {
        response = readRes.content;
      }
    } else {
      try {
        const tightened = tightenPrivateRegularFile(reportPath);
        if (!tightened.safe) problems.add('输出报告不是受限普通文件');
      } catch {
        // Best-effort permission tightening on retained failure artifacts; never expose contents.
      }
    }
  }

  if (!cleanExit || typeof response !== 'string' || !response.trim()) {
    const responseType =
      !gemini && !cleanExit
        ? 'unchecked'
        : response === null
          ? 'null'
          : Array.isArray(response)
            ? 'array'
            : typeof response;
    const problemList = [...problems];
    const error = cleanExit
      ? `缺少非空最终报告，核对临时目录 ${reportDir}，保留原会话`
      : `${cli} 未完整成功，退出码 ${code}${problemList.length ? `（${problemList.join('；')}）` : ''}。核对临时目录 ${reportDir}，禁止自动重试或降级`;
    return {
      ok: false,
      error,
      session: session ?? null,
      cliVersion,
      reportDir,
      diagnostic: {
        exitCode: code,
        signal: exitSignal,
        terminal,
        responseType,
        responseBytes: typeof response === 'string' ? Buffer.byteLength(response) : null,
        problems: problemList,
      },
      retry: false,
    };
  }

  if (gemini) writePrivateReport(reportPath, response);
  return {
    ok: true,
    session: session!,
    reportedModel,
    cliVersion,
    reportPath,
    reportDir,
    responseBytes: Buffer.byteLength(response),
  };
}

function readPromptFile(file: string): string {
  const st = statSync(file, { throwIfNoEntry: false });
  check(st?.isFile(), `prompt 文件不存在或不是普通文件：${file}`);
  const buf = readFileSync(file);
  check(buf.length > 0 && !buf.includes(0), 'prompt 文件不能为空且必须为纯文本');
  const content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  check(content.trim().length > 0, 'prompt 内容不能为空');
  return content;
}

function checkUniqueTokens(tokens: { kind: string; name?: string; value?: string }[]) {
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option' || !token.name) continue;
    check(!seen.has(token.name), `重复参数 --${token.name}`);
    seen.add(token.name);
    check(token.value === undefined || token.value.trim().length > 0, `参数不能为空 --${token.name}`);
  }
}

async function runStandaloneCli(argv: string[]) {
  const [action, ...rest] = argv;
  check(
    action === 'send',
    '用法：local_cli_transport.mts send --to <agy_cli|codex_cli> --cwd <dir> --prompt-file <path> [--permission read-only|read-only-git|unrestricted] [--model <m>] [--effort <e>] [--resume <uuid>] [--non-git]'
  );
  const str = { type: 'string' } as const;
  const flag = { type: 'boolean' } as const;
  const { values: v, tokens } = parseArgs({
    args: rest,
    tokens: true,
    allowPositionals: false,
    options: {
      to: str,
      cwd: str,
      'prompt-file': str,
      permission: str,
      model: str,
      effort: str,
      resume: str,
      'non-git': flag,
    },
  });
  checkUniqueTokens(tokens);
  check(v.to === 'agy_cli' || v.to === 'codex_cli', '需填写 --to agy_cli 或 codex_cli');
  check(v.cwd && v.cwd.trim(), '缺少 --cwd');
  check(v['prompt-file'] && v['prompt-file'].trim(), '缺少 --prompt-file');
  const permission = (v.permission ?? 'read-only') as PermissionProfile;
  check(
    permission === 'read-only' || permission === 'read-only-git' || permission === 'unrestricted',
    '需填写 --permission read-only、read-only-git 或 unrestricted'
  );

  const prompt = readPromptFile(v['prompt-file']);
  const result = await runCliCommand({
    agent: v.to,
    cwd: realpathSync(v.cwd),
    prompt,
    permissionProfile: permission,
    model: v.model,
    effort: v.effort,
    resume: v.resume,
    nonGit: !!v['non-git'],
    onStarted: ({ session, reportedModel }) => {
      process.stdout.write(JSON.stringify({ event: 'started', agent: v.to, session, reportedModel }) + '\n');
    },
  });

  if (!result.ok) {
    process.stdout.write(
      JSON.stringify({
        status: 'failed',
        error: result.error,
        cliVersion: result.cliVersion,
        diagnostic: result.diagnostic,
        retry: false,
      }) + '\n'
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    JSON.stringify({
      event: 'received',
      agent: v.to,
      permission,
      cliVersion: result.cliVersion,
      session: result.session,
      reportedModel: result.reportedModel,
      reportPath: result.reportPath,
      responseBytes: result.responseBytes,
    }) + '\n'
  );
}

const isMain =
  typeof process.argv[1] === 'string' &&
  existsSync(process.argv[1]) &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);

if (isMain) {
  runStandaloneCli(process.argv.slice(2)).catch((error: Error) => {
    process.stdout.write(JSON.stringify({ status: 'failed', error: error.message, retry: false }) + '\n');
    process.exitCode = 1;
  });
}
