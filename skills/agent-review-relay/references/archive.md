# Optional local archive

Ask before retaining reports beyond the current handoff. Run `node --experimental-strip-types /absolute/path/to/scripts/review-archive.mts` with the commands below from the actual reviewed workspace. It creates or reuses `~/.agents/reviews`, outside the workspace and Git common directory. Keep this store private (0700 directories, 0600 files, no symlinks). Git worktrees share a project identity. In non-Git directories identity follows the real path. Do not move, claim or overwrite another archive.

Local reviews need Node built-ins and Git for Git identity. For Dot or Grok ledger proof, [external review](dispatch.md) additionally needs Python 3 and compatible `agent-dispatch`. The v1 role `gemini` identifies the `agy` side. Other review roles are `codex`, `dot` and `grok`. Publication also accepts author `mixed`. Keep requested and reported models and effort separate. Fixed headings in the v1 archive are in Chinese for byte compatibility.

## Lifecycle

1. `init <slug>` once. Use a short neutral lowercase slug with letters, digits, dashes or underscores. Keep both `review_id` and `summary_id`. Resume with the same identifiers.
2. `record <review_id>` reads one JSON object on stdin for each attempt. Start round and attempt at 1. Use `proposal`, `impl`, `final`, numbered `batch1` / `batch1-final` etc. or `combined-final`. Count implementation and its final together. An attempt in a round preserves its target and proposal digest. Use the full Git commit or `non-git`. For proposals supply `proposal_sha256` or an absolute, safe `proposal_source` up to 128 KiB. Keep the latest returned fingerprint.
3. `publish <review_id>` reads the decision on stdin. Include the latest fingerprint, all required phase targets and the actual last target. Require all necessary independent reviewers to approve the same version with complete evidence. Mark material gaps as limited. Only start a final after approval of the latest implementation round.
4. `verify <review_id>` checks identity, state, evidence and publication. `verify-summary <summary_id>` checks the summary separately. A legacy result is informational. Pending returns exit 2. Inspect both outputs before deleting temporary evidence.

Example inputs for a completed, independently reviewed non-Git sample. Substitute the real private source path and returned fingerprint. Never issue a pass just because delivery succeeded.

```json
{"phase":"impl","round":1,"attempt":1,"reviewer":"gemini","target":"non-git","delivery_status":"delivered","coverage":"complete","verdict":"pass","findings_counts":{},"preservation":"verbatim","source":"/absolute/private/report.md","disposition":"Verified the exact draft against its cited primary evidence."}
```

```json
{"fingerprint":"REPLACE_WITH_LATEST_FINGERPRINT","task":"Draft review","author":"codex","body":"Describe the target, evidence and limits here.","final_target":"non-git","required_targets":{"impl":"non-git"},"final_verdict":"pass","final_coverage":"complete"}
```

## Evidence and recovery

- JSON input is limited to 1 MiB. Delivered reports use absolute paths, up to 2 MiB, with nonnegative P0–P3 counts. Use `verbatim` only for safe originals. For `redacted` provide only the sanitized file and a note. For `withheld` omit the file and explain the effect. Label chat copies `chat_copy_unverified`. An unverified chat copy must have a null verdict, even for a local role. It cannot clear an unexpected Git state. Record `session`, `requested_model`, `reported_model`, `requested_effort` and `reported_effort` where known.
- Verdict values are `pass`, `needs_changes`, `needs_user_decision` or null. Only `complete` can pass. For `review_blocked`, `delivery_failed` or `unexpected_git_state` keep safe metadata and `missing_reason`. Omit the report, counts and verdict. Resolve Git anomalies for that reviewer and target before advancing.
- A new attempt invalidates the prior publication. For an interrupted write, inspect the current state and use `recover <review_id>`. Reissue identical inputs only for the same attempt. Never reuse a receipt or request for a new attempt. Within the same lane and review round, a delayed older transport round must not replace a newer decision. An unpublished snapshot still needs an explicit decision. A held lock requires checking the owning process. Preserve ambiguous files and credentials privately. Never bulk-remove locks, relax permissions or use prior success as evidence for a changed target.


When the reviewer fixes a defect, the next round changes both the target and the single reviewer. For a handoff from the `gemini` role to `codex`, include this `group_change` in the new attempt and replace the two revision placeholders with the actual full commit IDs.

```json
{"kind":"relay_handoff","previous_target":"PREVIOUS_COMMIT","new_target":"NEW_COMMIT","prior_issues":"Describe the original defect","dispositions":{"gemini":"Explain how the revised code was checked"}}
```

Only use this form to transfer a single-reviewer repair. Dropping a required reviewer from a group requires an explicit user decision and disposition for every removed member.
