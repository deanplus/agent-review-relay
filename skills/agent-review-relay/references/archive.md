# Optional local archive

Confirm the retention policy before retaining reports beyond the current handoff. Run `node --experimental-strip-types /absolute/path/to/scripts/relay.mts archive` with the commands below from the actual reviewed workspace. It creates or reuses `~/.agents/reviews`, outside the workspace and Git common directory. Keep this store private (0700 directories, 0600 files, no symlinks). Git worktrees share a project identity. In non-Git directories identity follows the real path. Do not move, claim or overwrite another archive.

Local reviews need Node built-ins and Git for Git identity. For Dot or Grok ledger proof, [external review](dispatch.md) additionally needs Python 3 and compatible `agent-dispatch`. The v1 role `gemini` identifies the `agy` side. Other review roles are `codex`, `dot` and `grok`. Publication also accepts author `mixed`. Keep requested and reported models and effort separate. Fixed headings in the v1 archive are in Chinese for byte compatibility.

## Lifecycle

1. `init <slug>` once. Use a short neutral lowercase slug with letters, digits, dashes or underscores. Keep both `review_id` and `summary_id`. Resume with the same identifiers.
2. `record <review_id>` reads one JSON object on stdin for each attempt. Start round and attempt at 1. Use `proposal`, `impl`, `final`, numbered `batch1` / `batch1-final` etc. or `combined-final`. Count implementation and its final together. An attempt in a round preserves its target and proposal digest. Use the full Git commit, a local worktree version or `non-git`. For proposals supply `proposal_sha256` or an absolute, safe `proposal_source` up to 128 KiB. Keep the latest returned fingerprint.
3. `publish <review_id>` reads the decision on stdin. Include the latest fingerprint, all required phase targets and the actual last target. Require all necessary independent reviewers to approve the same version with complete evidence. Mark material gaps as limited. Only start a final after approval of the latest implementation round.
4. `verify <review_id>` checks identity, state, evidence and publication. `verify-summary <summary_id>` checks the summary separately. A legacy result is informational. Pending returns exit 2. Inspect both outputs before deleting temporary evidence.

Example inputs for a completed, independently reviewed non-Git sample. Substitute the real private source path and returned fingerprint. Never issue a pass just because delivery succeeded.

```json
{"phase":"impl","round":1,"attempt":1,"reviewer":"gemini","target":"non-git","delivery_status":"delivered","coverage":"complete","verdict":"pass","findings_counts":{},"preservation":"verbatim","source":"/absolute/private/report.md","disposition":"Verified the exact draft against its cited primary evidence."}
```

```json
{"fingerprint":"REPLACE_WITH_LATEST_FINGERPRINT","task":"Draft review","author":"codex","body":"Describe the target, evidence and limits here.","final_target":"non-git","required_targets":{"impl":"non-git"},"final_verdict":"pass","final_coverage":"complete"}
```

## Strict Git deliveries

For high-risk or related batches using the private local Git archive and authorized unrestricted execution, start **one** strict delivery before the first handoff. Use its review ID across batches. Ordinary archives, interactive checks and worktree snapshots cannot clear this gate. If earlier batches were separate, retain those records and use a strict combined final from the original base. Never expand permissions or retention to run this check.

### Pin the scope

From the clean Git root, choose the full commit before the earliest related change. Set 1–64 unique scenario IDs (lowercase letters, digits, dash or underscore, starting with a letter or digit, up to 64 characters). Describe the actual triggers and expected observations in the handoff. For an automated check, pin the approved test command as a JSON array of arguments. The example assumes the project has a test script. Use only trusted commands with no secrets. A suite can cover multiple scenarios.

```bash
relay="$HOME/.agents/skills/agent-review-relay/scripts/relay.mts"
base=$(git rev-parse HEAD)  # before implementing
check='["pnpm","test"]'
printf '{"base":"%s","scenarios":["retry","replay"],"check_argv":%s}\n' "$base" "$check" |
  node --experimental-strip-types "$relay" archive init-strict retry-change
```

Save both IDs. Record proposals and any intermediate reviews as usual. For non-automated checks omit both `check_argv` and `--check-argv`. All scenarios still need independent execution. Changes to the frozen specification require a new delivery, preserving prior records and the earliest base.

### Review the full candidate

Commit the candidate. Use the [local CLI](local-cli.md) with a fresh reviewer and the actual candidate author. Only when already authorized for unrestricted access, use the following Bash example for a single batch.

```bash
id=REPLACE_REVIEW_ID
sha=$(git rev-parse HEAD)
args=(--author codex --request 'Review retry and replay handling.' --round 1
      --handoff 'Fail two attempts, then recover. Replay the last event. Expect one dispatch overall.'
      --base "$base" --target "$sha" --delivery "$id" --check-argv "$check"
      --permission unrestricted)
node --experimental-strip-types "$relay" plan "${args[@]}"
# Check the plan, test command, permissions and data scope before running.
node --experimental-strip-types "$relay" run "${args[@]}" --plan CHECKED_ID
```

For the [personal profile](profile.md), remove `--permission unrestricted` and put `--profile` before `plan` and `run`. Strict reviews are report-only even under that profile. No repairs, dirty trees, restricted clients or resumed sessions. The candidate author fixes issues. Repeat with a new session, updated target, previous commit and next round in the same phase. The original round limits apply. One full implementation review can suffice. Use `--final` after ordinary implementation approval. Numbered batches need `--final --combined` (phase `combined-final`, starting at round 1). Follow the [phase-specific handoff rules](local-cli.md#pass-the-review-context).

The reviewer returns exactly one unindented line like this in the original report.

```text
RELAY_RESULT {"verdict":"pass","scenarios":[{"id":"retry","action":"ran","passed":true,"command":"pnpm test","observed":"No dispatch during either failure"},{"id":"replay","action":"ran","passed":true,"command":"pnpm test","observed":"One dispatch after recovery and replay"}]}
```

Missing, repeated, failed, compared or unverified cases cannot clear the gate. Only after receiving an eligible report does the CLI execute the explicitly repeated test command directly, without a shell, from the worktree root (five minutes, 8 MiB output limit). It retains the command, status and output digests, excluding raw test output. A missing receipt or nonzero exit leaves the delivery unapproved. Preserve the received report and record the actual gap or finding. Inspect the workspace before continuing. A zero exit cannot prove test quality or the truth of a reviewer's observations.

### Record and gate

Copy the successful event's `receipt_sha256`, session, reviewer, round, version and original report path into the corresponding `record` input (`source` for the path, `preservation: "verbatim"`). Check for sensitive content before retaining anything. Only a matching original can qualify. Receipts under the private task's `receipts/` bind the previous attempts, scope and report digest. Record each attempt in order. A concurrent change can make a receipt stale. Use one local final reviewer and name the opposite candidate author in `publish` (`codex` or `gemini`). For earlier mixed repairs, preserve the history separately and have the last repair author request a strict combined final. Do not publish an overall pass on intermediate records alone. Verify the publication and summary as usual.

Immediately before each separately authorized release, check the actual immutable commit and pass that same commit to the release step only on exit zero.

```bash
node --experimental-strip-types "$relay" gate --delivery "$id" --target "$sha"
```

This local command uses no profile, external reviewer or test command. `HEAD` resolves the current commit. An explicit full commit can differ from HEAD. Never substitute a moving branch, worktree or different artifact for the approved commit. Historical verification and a summary alone cannot clear the gate. The caller controls which deliveries require it and must enforce it at each release entry point. This does not intercept direct Git or deployment commands, authenticate a malicious local user or authorize release.

## Worktree targets

For a local [worktree review](local-cli.md#review-uncommitted-files) copy `target` and the entire `worktree` object from the checked receipt (or plan on failure) into each attempt. The private record retains sorted paths, byte digests and the index digest. File bodies are excluded. Confirm that retaining these paths is authorized. A changed version needs a new round. Keep proposal targets as Git commits. Use the actual `wt:` value for the corresponding implementation or final in `required_targets` and for `final_target` when last. These targets cannot be used for external proofs or repair handoffs. Verification checks the historical record. Recheck the current files separately.

Identify the approved phase, version, independent checks, comparisons, gaps and outstanding runtime checks in the publication body and handoff. Read the summary's rounds alongside its verdict and coverage. Approval of a proposal alone clears only that proposal.

## Related batches

Prefer one review ID for related batches. If they already have separate IDs, preserve them, verify each publication and check the actual batch targets and gaps. Record the fresh `combined-final` in a new review ID from round 1. Cite the earlier IDs, ranges, earliest baseline, candidate and scenario evidence in the decision body. In either layout include exactly the phases actually recorded under that ID and their latest targets in `required_targets`. For a combined-only record this is just `combined-final` at the candidate.

For ordinary archives, a received report confirms delivery. Verification checks the selected record and its declared phases. The caller still checks for missing reviews across IDs and whether the decisive scenarios actually ran on the candidate.

## Evidence and recovery

- JSON input is limited to 1 MiB. Delivered reports use absolute paths, up to 2 MiB, with nonnegative P0–P3 counts. Use `verbatim` only for safe originals. For `redacted` provide only the sanitized file and a note. For `withheld` omit the file and explain the effect. Label chat copies `chat_copy_unverified`. An unverified chat copy must have a null verdict, even for a local role. It cannot clear an unexpected Git state. Record `session`, `requested_model`, `reported_model`, `requested_effort` and `reported_effort` where known.
- Verdict values are `pass`, `needs_changes`, `needs_user_decision` or null. Only `complete` can pass. For `review_blocked`, `delivery_failed` or `unexpected_git_state` keep safe metadata and `missing_reason`. Omit the report, counts and verdict. Resolve Git anomalies for that reviewer and target before advancing.
- A new attempt invalidates the prior publication. For an interrupted write, inspect the current state and use `recover <review_id>`. Reissue identical inputs only for the same attempt. Never reuse a receipt or request for a new attempt. Within the same lane and review round, a delayed older transport round must not replace a newer decision. An unpublished snapshot still needs an explicit decision. A held lock requires checking the owning process. Preserve ambiguous files and credentials privately. Never bulk-remove locks, relax permissions or use prior success as evidence for a changed target.


When the reviewer fixes a defect, the next round changes both the target and the single reviewer. For a handoff from the `gemini` role to `codex`, include this `group_change` in the new attempt and replace the two revision placeholders with the actual full commit IDs.

```json
{"kind":"relay_handoff","previous_target":"PREVIOUS_COMMIT","new_target":"NEW_COMMIT","prior_issues":"Describe the original defect","dispositions":{"gemini":"Explain how the revised code was checked"}}
```

Only use this form to transfer a single-reviewer repair. Dropping a required reviewer from a group requires an explicit user decision and disposition for every removed member.

## Selecting and maintaining records

The caller records CLI and asynchronous reviews. In an interactive review agree who owns the record and return its location. Follow [the workflow](workflow.md) for destination precedence. For an in-project record use a self-contained document, relative links and the project's designated directory. Check sensitive content and `git check-ignore` before any approved commit. Never move prior reports. If both destinations are authorized, also record the in-project location in `in_repo_record`. Keep exclusive destinations exclusive.

Start each round's attempts at 1 and increment consecutively. Record supplemental evidence, renewed delivery and recovery as new attempts. Deduplicate findings across attempts. Keep actual and requested session, client, model and effort facts distinct. Report the baseline, revisions, commands, limitations, evidence, resolutions and outstanding checks. If splitting an existing implementation into batches, keep `impl` and `final` for the first batch. Start the new one at `batch2`. Accept the latest implementation before starting its final at the next round number.

An unexpected Git state must be investigated and resolved by the same reviewer for the same phase and target. Do not advance using an unrelated success. For `recover_first` or `recover_required` inspect the snapshot and run `recover`. Preserve staged recovery files. On `replay_record_required`, supply the original identical attempt input and recover again. Stop on evidence conflicts. Recheck both publication files before cleanup. For cross-project analysis prefer verified, disclosure-safe summaries. Never infer approval from pending, unverified or legacy summaries.
