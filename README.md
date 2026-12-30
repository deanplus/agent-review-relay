# Agent Review Relay

Ask a second agent to review a version of a plan, a code change or a research claim. Track what the reviewer actually verified and hand fixes back for an independent check.

Start with two sessions. The interactive workflow needs no CLI, service, mailbox or account setup beyond the sessions you use. The optional local CLI defaults to a **file-only report**. Verified restricted execution is available only for the `agy` client. Do not use unrestricted execution on untrusted content or without separate authorization.

## Install locally

For Codex, use Git and a POSIX shell to copy [the Skill folder](skills/agent-review-relay/) into your personal skills directory. If you already have a checkout, start at its root and skip the first two commands. The copy step stops if the destination already exists.

```sh
git clone https://github.com/deanplus/agent-review-relay.git
cd agent-review-relay
mkdir -p "$HOME/.agents/skills"
test ! -e "$HOME/.agents/skills/agent-review-relay" && test ! -L "$HOME/.agents/skills/agent-review-relay" &&
  cp -R skills/agent-review-relay "$HOME/.agents/skills/"
```

Open a new Codex session and check that `agent-review-relay` appears in the skill picker. For other clients, use their own skills directory and reload skill discovery.

Alternatively, use a symlink to that folder or a compatible installer, for example `pnpm dlx skills add "$PWD" --skill agent-review-relay`. Review the installer and choose the desired agents. No installation script changes global instructions. To uninstall, remove only the installed folder or link. Existing reports and archives remain yours.

## Try a two-session review

Paste this into the first session. The draft is fictional and safe to share.

```text
Use $agent-review-relay to prepare an independent review of draft-v1.
Include the exact draft in a report-only handoff. Do not send it or edit it.

draft-v1
Keep each backup for at least seven days.
Delete every backup 24 hours after creation.
```

1. Check the [handoff](skills/agent-review-relay/references/handoff.md) for the version, both sentences and the report-only instruction. For a file, include a SHA-256 digest of the exact bytes and provide access to the file.
2. Paste the completed handoff into a separate, authorized session. Ask it to identify the version, quote the conflicting requirements and give a verdict. A reviewer should flag that deleting a backup after one day prevents keeping it for seven.
3. Bring the reply back to the first session and ask it to check the finding against `draft-v1`. Expect a request for changes. If you revise the draft, give it a new version and have that version checked separately.

## Optional integrations

The [review workflow](skills/agent-review-relay/references/workflow.md) and all local commands ship in the Skill. Use `scripts/relay.mts` for planning, running, recording a blocked review or managing an archive. A trusted user instruction can opt into a [personal profile](skills/agent-review-relay/references/profile.md) with explicit `--profile`. No project configuration activates it.

| Path | Requirements and limits |
| --- | --- |
| [Local CLI](skills/agent-review-relay/references/local-cli.md) | Node.js 22.6+ with type stripping, Git, trusted PATH and an authenticated reviewer CLI. Experimental. `agy` 1.6.4 supports file-only review. Trusted Git queries additionally require macOS. `codex` CLI currently requires explicit unrestricted execution. No automatic fallback. |
| [Private archive](skills/agent-review-relay/references/archive.md) | Opt in to store records under `~/.agents/reviews`. Local roles use Node built-ins and Git for Git identity. |
| [External receipts](skills/agent-review-relay/references/dispatch.md) | Separate approved channel. Ledger verification for Dot or Grok additionally requires Python 3 and compatible `agent-dispatch` with `accepted-receipt-v1`. |

For uncommitted documents use a [worktree review](skills/agent-review-relay/references/local-cli.md#review-uncommitted-files). List the drafts and decisive inputs in a private file. The reviewer reports findings and the author makes any edits. The receipt identifies the actual files even when several drafts share one Git commit.

Inspect the full local plan before approving any transfer. Requests, plans, command arguments, reports and archive evidence may contain sensitive content. A reviewer CLI can send context to its provider. Use sanitized samples and an isolated workspace. Never post a full plan, credentials or raw reports publicly.

## Development

Use `pnpm install --frozen-lockfile` and `pnpm test` in the checkout. Tests use synthetic repositories, stub clients and temporary homes. Runtime scripts need no package installation.

## License

Agent Review Relay is licensed under the [MIT License](LICENSE). The standalone Skill includes [its license](skills/agent-review-relay/LICENSE) and the [MIT notice for the bundled agent-dispatch transport](skills/agent-review-relay/scripts/vendor/LICENSE). See [transport provenance](skills/agent-review-relay/scripts/vendor/UPSTREAM.md) for the exact source revision.
