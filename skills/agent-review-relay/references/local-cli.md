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
- Keep `--target` at HEAD, `--base` at the original baseline. Use `--previous` for the last target and `--resume` with the exact session UUID. If resume is impossible, state `--fresh-reason` on a later round. Supply prior context separately via `--handoff`. Start finals fresh with `--final`, adding `--combined` for multiple batches. See [round limits](handoff.md).
- Commit intended changes first. For verified unrelated changes use `--preserve-dirty`. For an actual isolation conflict use `--unsafe-reason` and report only. Branch, HEAD and pending changes are checked. Ignored files and external side effects are outside these checks. Re-plan any drift. The ID binds inputs and implementation, never authority.
- For platform denial, record `blocked --target VERSION --reason 'actual reason'` locally. It needs no client and exits 2. Do not resend, reroute or change permissions automatically.

## Read the result

Parse newline-delimited JSON. Require a successful exit, a matching session, `received`, no unexpected changes and a nonempty report. `started` alone is insufficient. Confirm the reported target and any new commit yourself. For errors check bounded diagnostics and the actual worktree before any authorized recovery. Keep failed evidence private.

Read `received.report` (temporary private file, mode 0600), deliver the conclusion and verify any requested archive. Then remove only that attempt's report and empty private directory. No persistent archive is created by the launcher.

## Approval, retries and interruptions

Check installed client capabilities and authentication at setup and after upgrades. Inspect the emitted command, working directory, prompt, permission, transport, destination and approval text. Reuse the exact argument vector and plan ID. Follow host approval requirements with the actual approval text. A scoped standing grant can cover a repeated request, subject to current platform rules. Do not infer a new authorization from the plan.

On a pending decision preserve the workspace. If the host refuses the launch before it starts, run `blocked` with the exact target and a safe description of the actual refusal. Add `--needs-confirmation` only if a new decision about a specific risk is required. State what was declined, the risk, the unreviewed scope and what would allow it. Do not shrink the scope, change the provider, bypass a denial or request the same consent again.

Keep a pollable process. Check the initial launch within 10 seconds and subsequent status at intervals of at most 60 seconds. Stream fragments indicate activity only. Check the exit status, terminal event, final response type, UTF-8 byte count and Git state. Never assemble a report from deltas. Missing, blank or malformed responses and nonzero exits fail even after a start event. Diagnostics omit content and cannot establish upstream causes. If Git state is unavailable, inspect manually. Any unexpected state takes precedence over a delivered report. Preserve it for investigation.

Before retrying, check for a commit, pending edits, changed evidence and session identity. Keep the same round on recovery or supplemental evidence. Supply the actual UUID with `--resume` and separate context with `--handoff`, including for same-round recovery of a final. Never substitute a different target under an existing attempt.
