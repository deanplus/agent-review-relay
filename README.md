# Agent Review Relay

Ask a second agent to review a version of a plan, a code change or a research claim. Track what the reviewer actually verified and hand fixes back for an independent check.

Start with two sessions. The interactive workflow needs no CLI, service, mailbox or account setup beyond the sessions you use. The optional local CLI defaults to a **file-only report**. Verified restricted execution is available only for the `agy` client. Do not use unrestricted execution on untrusted content or without separate authorization.

## Install locally

Copy just [the Skill folder](skills/agent-review-relay/) into a supported skills directory. For example, from this checkout on a POSIX host, with the target name unused:

```sh
mkdir -p "$HOME/.agents/skills"
test ! -e "$HOME/.agents/skills/agent-review-relay" && test ! -L "$HOME/.agents/skills/agent-review-relay" &&
  cp -R skills/agent-review-relay "$HOME/.agents/skills/"
```

Alternatively, use a symlink to that folder or a compatible installer, for example `pnpm dlx skills add "$PWD" --skill agent-review-relay`. Review the installer and choose the desired agents. Reload skill discovery in your client. No installation script changes global instructions. To uninstall, remove only the installed folder or link. Existing reports and archives remain yours.

## Try it

“Use agent-review-relay to get an independent review of this draft. Prepare a handoff for a separate session. Don't send it or implement anything.”

Paste the [handoff](skills/agent-review-relay/references/handoff.md) into an authorized, independent session with access to the draft. Bring the response back for evidence and version checks. If the reviewer changes code with permission, the original author checks the complete new revision. A delivery receipt cannot approve a change.

## Optional integrations

The [review workflow](skills/agent-review-relay/references/workflow.md) and all local commands ship in the Skill. Use `scripts/relay.mts` for planning, running, recording a blocked review or managing an archive. A trusted user instruction can opt into a [personal profile](skills/agent-review-relay/references/profile.md) with explicit `--profile`. No project configuration activates it.

| Path | Requirements and limits |
| --- | --- |
| [Local CLI](skills/agent-review-relay/references/local-cli.md) | Node.js 22.6+ with type stripping, Git, trusted PATH and an authenticated reviewer CLI. Experimental. `agy` 1.6.4 supports file-only review. Trusted Git queries additionally require macOS. `codex` CLI currently requires explicit unrestricted execution. No automatic fallback. |
| [Private archive](skills/agent-review-relay/references/archive.md) | Opt in to store records under `~/.agents/reviews`. Local roles use Node built-ins and Git for Git identity. |
| [External receipts](skills/agent-review-relay/references/dispatch.md) | Separate approved channel. Ledger verification for Dot or Grok additionally requires Python 3 and compatible `agent-dispatch` with `accepted-receipt-v1`. |

Inspect the full local plan before approving any transfer. Requests, plans, command arguments, reports and archive evidence may contain sensitive content. A reviewer CLI can send context to its provider. Use sanitized samples and an isolated workspace. Never post a full plan, credentials or raw reports publicly.

## Development

Use `pnpm install --frozen-lockfile` and `pnpm test` in the checkout. Tests use synthetic repositories, stub clients and temporary homes. Runtime scripts need no package installation.

## License

Agent Review Relay is licensed under the [MIT License](LICENSE). The standalone Skill includes [its license](skills/agent-review-relay/LICENSE) and the [MIT notice for the bundled agent-dispatch transport](skills/agent-review-relay/scripts/vendor/LICENSE). See [transport provenance](skills/agent-review-relay/scripts/vendor/UPSTREAM.md) for the exact source revision.
