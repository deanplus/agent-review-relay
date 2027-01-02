# Optional personal profile

Use this only when a trusted user instruction explicitly chooses an unrestricted local repair relay. This version uses Chinese review prompts for the personal relay. Public CLI modes and interactive handoffs remain independent. The switch does not grant permission or bypass host approval.

## Setup

Install both reviewed Skills under `~/.agents/skills` or `~/.gemini/config/skills`. The first installed copy wins in that order. Use trusted, user-controlled paths, a trusted HOME, PATH and runtime. The public CLI uses its bundled transport. A profile requires the installed `agent-dispatch` transport. An explicit, trusted absolute `AGENT_DISPATCH_LOCAL_CLI` takes precedence only in profile mode. An invalid override fails. Never take overrides from reviewed content. Respect any narrower host grant, including a required installed transport.

Create `~/.config/agent-review-relay` as a private directory (0700). Its only input is `policy.json`, a current-user-owned, single-link regular file (0600). Keep it outside source control. Configure it only after separate user approval of the provider, data scope, execution permissions and local fixes. No policy file is created or updated by the CLI.

The example below is deliberately incomplete until you choose actual models, scope, approval text and a reviewed digest. Review every message against the real permissions. Neither the prompts nor file permissions sandbox the client.

```json
{
  "version": 1,
  "permission": "unrestricted",
  "mode": "auto",
  "cliSha256": "<reviewed SHA-256 of scripts/relay.mts>",
  "models": {
    "agy": {"model": "<agy model ID>", "effort": "medium"},
    "codex": {"model": "<codex model ID>", "effort": "medium"}
  },
  "messages": {
    "scope": "Examine the authorized workspace and evidence. Exclude secrets.",
    "materials": "Examine only the specified materials.",
    "reportAction": "No edits, staging or commits in {{workspace}}. Reason {{reason}}.",
    "context": "authorized workspace context and evidence",
    "contextProposal": "proposal and authorized evidence",
    "contextMaterials": "specified materials",
    "approval": "Allow {{cli}} ({{model}}) to send {{context}} to {{service}} from {{cwd}}? Unrestricted network and system access, no sandbox. {{decision}}."
  }
}
```

Review the installation independently before trusting it. Verify the package and compute the entry digest from that verified copy, for example with `shasum -a 256 scripts/relay.mts` inside the Skill. The entry pins both local engines. A reviewed entry digest prevents accidental profile reuse after a normal upgrade. These checks cannot protect against a malicious replacement of the verifier itself. After updates, inspect changes, explicitly refresh the approved digest and generate a new plan.

## Daily use

From the actual root, first choose retention. With the private archive selected, **initialize before the first attempt in either direction**. The caller keeps the IDs, records every attempt, publishes the decision and checks both outputs before cleanup. Skip the archive commands if retention is off or another destination is required.

For high-risk or related commit batches use the [strict delivery procedure](archive.md#strict-git-deliveries) instead, including the profile-specific flags there. The following Bash example covers one ordinary local implementation review. Choose the actual author once. Use the installed entry without permission, mode, model or effort overrides.

```bash
review_relay() { node --experimental-strip-types "$HOME/.agents/skills/agent-review-relay/scripts/relay.mts" "$@"; }
private_dir=$(mktemp -d) || exit 1
review_relay archive init sample-change
# Save the returned IDs
review_id=REPLACE_REVIEW_ID
summary_id=REPLACE_SUMMARY_ID

author=codex  # Codex sends to agy. Archive author codex, reviewer gemini.
# author=agy  # agy sends to Codex. Archive author gemini, reviewer codex.
args=(--author "$author" --round 1 --request 'Review this change.'
      --base "$(git rev-parse HEAD^)" --target "$(git rev-parse HEAD)")
review_relay --profile plan "${args[@]}"
# Inspect the full plan and obtain any required approval
review_relay --profile run "${args[@]}" --plan 'CHECKED_ID'
```

For [uncommitted files](local-cli.md#review-uncommitted-files) replace the base with `--worktree "$list"` and supply the handoff. Proposals, worktree reviews, explicit no-edit tasks, unsafe isolation and non-Git reviews stay report-only. A stale plan requires inspection and a new plan. Never fall back silently.

Prepare `attempt.json` and `decision.json` in `$private_dir` using the [archive examples and failure rules](archive.md). For either author copy the actual `reviewer`, `session`, `round`, `target` and any `worktree` from the checked receipt. Map model and effort fields to snake case. Set phase, attempt, delivery, coverage, findings, verdict and disposition from the evidence. Use the original report as `source` only when safe. If the reviewer committed a fix, record it separately and hand it back before approval.

```bash
# Repeat for every attempt, including failures
review_relay archive record "$review_id" < "$private_dir/attempt.json"
# Use the latest fingerprint and the actual archive author in decision.json
review_relay archive publish "$review_id" < "$private_dir/decision.json"
review_relay archive verify "$review_id"
review_relay archive verify-summary "$summary_id"
```

Check every result. Preserve temporary evidence until both checks confirm the publication. Use `review_relay blocked` and `review_relay archive` without the profile switch. Neither command needs the profile or a reviewer client.
