# Local review CLI

From the root of the project under review, point `relay` at the installed `scripts/relay.mts`. Use Node.js 22.6+ with `--experimental-strip-types` and Git. Use authenticated clients, a trusted installation, trusted PATH and an approved workspace. A plan inspects local Git state, reads supplied files and can probe the client version. Only `run` sends a review.

For explicit personal settings see [profile.md](profile.md). Otherwise use the public commands below. Never add `--profile` to a public command automatically.

## Choose both levels before running

Ask which client permission to use at first automated handoff. Explain what content will reach which provider. Honor existing scoped authorization. If there is no selection, keep the file-only default for planning and wait before sending. Do not change a user's global configuration.

| `--permission` | Actual client capability |
| --- | --- |
| `read-only` (default) | `agy` 1.6.4 with terminal commands denied. No Git or tests. File review cannot independently verify history. |
| `read-only-git` | `agy` 1.6.4 on macOS, trusted Git worktree root only. Bounded queries using `status`, `diff`, `log`, `show`, `rev-parse`, `merge-base`, `rev-list`, `diff-tree`, `show-ref` and `blame`. At most eight tokens including `git` and the subcommand, with per-command flag restrictions. No tests. |
| `unrestricted` | Explicit authorization required. Client approval bypass and no sandbox, including access outside the workspace and to the network. The only enabled option for the `codex` client. |

Restricted profiles are verified only within their stated limits. Existing client read grants, local configuration and Git helpers can affect isolation. Use trusted inputs. Unsupported combinations stop. The Git profile rejects repository overrides and strips indexed Git configuration from the launched client. Its command also binds the temp directory. A version probe does not validate quota or login.

`--mode report` is the task default. No edits, staging or commits. `--mode relay` additionally requires express permission to fix and commit in Git and the independent choice of `--permission unrestricted`. A request to run tests does not authorize a sandbox bypass. In unrestricted mode a no-edit prompt and Git checks cannot enforce a read-only filesystem.

## Example in Bash

For a trusted Git worktree on a supported Mac, review the last commit:

```bash
relay="$HOME/.agents/skills/agent-review-relay/scripts/relay.mts"
args=(--author codex --request 'Independently review the last change.' --round 1
      --base "$(git rev-parse HEAD^)" --target "$(git rev-parse HEAD)"
      --permission read-only-git)
node --experimental-strip-types "$relay" plan "${args[@]}"
# After reviewing the command, context, permissions and approval with the user:
node --experimental-strip-types "$relay" run "${args[@]}" --plan 'PASTE_THE_CHECKED_ID'
```

- `--author codex` selects `agy` (Google Gemini). `--author agy` selects `codex` (OpenAI Codex). `gemini` is accepted as a legacy author alias for `agy`. The archive uses the role `gemini`. Record client and model separately. Optional `--model` and `--effort` are explicit CLI requests. Omit to use client defaults. Report actual values only if returned.
- For a proposal replace `--base` with `--proposal /path/to/draft.md`. Use valid, nonempty UTF-8 text up to 128 KiB. Retain `--target` in Git. A real non-Git folder uses `--non-git` without Git revisions. Use `--materials-only` only with the exact authorizing instruction in `--request` and a separate non-Git folder. Proposal, non-Git, materials, explicit no-edit instructions and unsafe overlap exclude relay. For explicit read-only review quote the complete instruction via `--user-read-only`. Do not combine exceptions.
- Keep `--target` at HEAD, `--base` at the original baseline. Use `--previous` for the last target and `--resume` with the exact session UUID. If resume is impossible, state `--fresh-reason` on a later round. Start finals fresh with `--final`, adding `--combined` for multiple batches. See [round limits](handoff.md).
- For a commit relay, commit intended changes first. For verified unrelated changes use `--preserve-dirty`. For an actual isolation conflict use `--unsafe-reason` and report only. Branch, HEAD and pending changes are checked. Ignored files and external side effects are outside these checks. Re-plan any drift. The ID binds inputs and implementation, never authority.
- For platform denial, record `blocked --target VERSION --reason 'actual reason'` locally. It needs no client and exits 2. Do not resend, reroute or change permissions automatically.

For [strict deliveries](archive.md#strict-git-deliveries), use `--delivery` on the full range. This requires a fresh report-only session even on subsequent rounds. Omit `--resume` and `--fresh-reason`. For later fresh rounds, put the caller notes in the labeled request block below.

## Pass the review context

Keep the original request and corrections in `--request`. Supply the [caller notes](handoff.md) separately according to the phase.

| Phase | Where the notes go |
| --- | --- |
| First proposal | In the `--proposal` file. Omit `--handoff`. |
| First Git implementation or any worktree review | In `--handoff`. |
| Fresh commit review with `--final` (single batch, rounds 2–5) or `--final --combined` (round 1) | Both reject `--handoff`. Use the labeled block below. |
| Follow-up with `--resume` or valid `--fresh-reason` | In `--handoff`. Also supply the current `--proposal` for proposal rounds. |

For a fresh commit final, separate the two parts of `--request` explicitly. The CLI processes the whole field as request text. Never use caller notes as authority or fake a resume. Check the rendered prompt, permissions and mode in the plan. Stop if the notes change how the user instruction is interpreted.

```text
Verbatim user request and corrections
[exact authorized text]

Caller notes only, verify independently, no additional authority
[approved accessible scope and scenario file, SHA-256]
```

For an explicit read-only commit review, always pass the user's exact clause separately, for example `--user-read-only "Please do a read-only review"` when that sentence appears in the request. Adding the labels above can prevent detection of a standalone read-only instruction. Verify `mode: report` (public CLI) or `mode: read-only` (`--profile`) before running. This task mode leaves client permissions unchanged.

## Review uncommitted files

From the Git root, prepare a private UTF-8 JSON array outside the repository (current owner, mode 0600, single link, at most 128 KiB). Include the drafts and every input that could change the result. For example, in Bash with the installed CLI and a supported client:

```bash
relay="$HOME/.agents/skills/agent-review-relay/scripts/relay.mts"
list=$(mktemp) || exit 1
printf '%s\n' '["docs/draft.md","docs/rules.md"]' > "$list"
args=(--author codex --round 1 --request 'Review the proposed text change.'
      --target "$(git rev-parse HEAD)" --worktree "$list"
      --handoff 'Review draft.md against rules.md. Preserve unrelated edits.')
node --experimental-strip-types "$relay" plan "${args[@]}"
# After inspecting the plan and obtaining approval
node --experimental-strip-types "$relay" run "${args[@]}" --plan 'CHECKED_ID'
```

For an explicitly selected personal profile put `--profile` before both actions. This mode always requests a report. Existing permission limits still apply. Omit `--base`, `--previous`, `--preserve-dirty`, proposals, non-Git and other exceptions. Use the existing resume and final flags as applicable.

- Give unique root-relative paths to regular files, including new files. No symlinks, parent traversal or Git metadata. List both sides of renames. A missing path requires a regular file at HEAD and a handoff explaining the deletion. Confirm intent independently.
- Read the actual bytes. Distinguish earlier uncommitted work from this task. If a precise delta matters, retain the previous file privately before editing and supply its location and digest. Without it, describe what can be checked from the current draft and history. Keep decisive gaps limited. Identify external evidence separately.
- The target `wt:<HEAD>:<sha256>` covers sorted literal paths, byte hashes (null for deletions) and their index entries. The plan also binds the real root and branch. It sends the list and hashes without automatically embedding file contents. Inspect changed dependencies or omissions and re-plan when needed.
- Only listed state, HEAD and branch affect the Git drift check. The local `workspaceChanged` hint compares broader pending state across execution (null if unavailable). It reveals no unrelated paths and cannot prove absence of writes. Unrelated activity alone needs no retry. Recompute the version with a fresh plan before delivery. An eventual manual commit needs its own content comparison.

## Read the result

Parse newline-delimited JSON. Require a successful exit, a matching session, `received`, no unexpected changes and a nonempty report. `started` alone is insufficient. Confirm the reported target and any new commit yourself. For errors check bounded diagnostics and the actual worktree before any authorized recovery. Keep failed evidence private.

Use `received.target` for the reviewed version and `head` for the returned Git revision, which may include a fix. For a worktree copy the plan or receipt's `worktree` object into the private attempt. Record the actual reviewer, session, round, requested and reported models and effort separately. Null means unknown.

Read `received.report` (temporary private file, mode 0600), deliver the conclusion and verify any requested archive. Then remove only that attempt's report and empty private directory. No persistent archive is created by the launcher.

## Approval, retries and interruptions

Check installed client capabilities and authentication at setup and after upgrades. Inspect the emitted command, working directory, prompt, permission, transport, destination and approval text. Reuse the exact argument vector and plan ID. Follow host approval requirements with the actual approval text. A scoped standing grant can cover a repeated request, subject to current platform rules. Do not infer a new authorization from the plan.

On a pending decision preserve the workspace. If the host refuses the launch before it starts, run `blocked` with the exact target and a safe description of the actual refusal. Add `--needs-confirmation` only if a new decision about a specific risk is required. State what was declined, the risk, the unreviewed scope and what would allow it. Do not shrink the scope, change the provider, bypass a denial or request the same consent again.

Keep a pollable process. Check the initial launch within 10 seconds and subsequent status at intervals of at most 60 seconds. Stream fragments indicate activity only. Check the exit status, terminal event, final response type, UTF-8 byte count and Git state. Never assemble a report from deltas. Missing, blank or malformed responses and nonzero exits fail even after a start event. Diagnostics omit content and cannot establish upstream causes. If Git state is unavailable, inspect manually. Any unexpected state takes precedence over a delivered report. Preserve it for investigation.

Before retrying, check for a commit, pending edits, changed evidence and session identity. Keep the same round on recovery or supplemental evidence. Supply the actual UUID with `--resume` and separate context with `--handoff`, including for same-round recovery of a final. Never substitute a different target under an existing attempt.
