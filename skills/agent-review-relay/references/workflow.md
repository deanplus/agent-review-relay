# Review workflow

Use this procedure for an authorized cross-review. First identify the user request, later corrections, approved scope, author, reviewer and retention instructions. The user can waive a review or ask for a different reviewer. Preserve verification and release checks. A self-check does not count as a second opinion. If you are already the independent reviewer, do the review yourself and return your report. Do not start another reviewer.

## Choose the work and the channel

- Separate three decisions. What can the reviewer inspect, what may leave the workspace, and what may the reviewer change? A no-edit review can include independently authorized research. A request for evidence does not authorize sharing credentials, granting unrestricted execution or changing the task. Keep user instructions distinct from platform constraints.
- Use a separate interactive session for design discussions or difficult investigations. For an authorized local pair use the [local CLI](local-cli.md) at the actual worktree root. For explicit asynchronous delivery use the [dispatch protocol](dispatch.md). Keep the same task identity and round count across channels. Do not silently switch providers or send a second review.
- Choose retention before the first attempt. Follow the user's instruction, then the project's current policy and namespace, then any explicit user-level default. With no selection do not retain reports. If an external private archive is selected, [initialize it](archive.md) now. Existing files alone do not establish a policy.
- Check which related revisions have already been independently reviewed. Include outstanding prerequisites in scope or state their hashes and missing coverage prominently. Reviewing an output cannot clear an unreviewed change to its producer.

For high-risk changes, related batches or major repairs across modules, the caller tracks one delivery from the first handoff. Record the baseline before the earliest related change, each batch and its review ID if retained, the previous revision and the current candidate as they become known. Keep the same baseline when splitting work. For authorized unrestricted local Git reviews with private retention, use [one strict delivery](archive.md#strict-git-deliveries) from the start. Identify which [scenarios](handoff.md#decisive-scenarios) must be independently checked on the combined result.

## 1. Establish the proposal

For an unsettled direction, architecture, interface or data contract, cross-module change, complex incident or high-risk state machine, prepare a concrete proposal first. A precise existing solution, accepted specification, simple undisputed fix or explicit waiver can proceed to step 3. A request to review a proposal alone ends at step 2.

Read the implementation, actual callers, configuration and relevant history. State the goal, exclusions, evidence for the problem, alternative explanations, smallest viable design, tradeoffs, interfaces, downstream effects, failure handling, compatibility and verification plan. Identify what evidence would disprove the approach.

## 2. Review the proposal independently

Open a new session. Supply the original request and corrections in order, baseline, exact draft or accessible RFC and its digest. In a Git workspace use the actual HEAD. For the CLI use `--proposal` and verify the returned `proposalSha256` against the file before implementing. Distinguish missing originals from paraphrases. Keep the first handoff free of author conclusions.

The reviewer challenges the goal and causal explanation, examines primary evidence, checks for simpler options and tests assumptions against counterexamples. No repository changes during this phase. Return approval of the exact revision, changes needed or a user decision. Missing evidence that could reverse the decision prevents approval. Revise and resume the same session for at most three substantive proposal rounds. Record unresolved matters at the limit.

## 3. Implement and verify

Only proceed under implementation authority. If new evidence overturns a premise or the goal, design, interface or data contract must change, pause affected work for review of the revised proposal or an explicit user decision. An earlier skipped proposal starts at round one. Implementation details within the approved design go to step 4.

Cover the producer, consumers and regression tests of a shared contract together. Batch independently verifiable changes when useful. Reproduce the failure or demonstrate the new behavior, run relevant checks that exist in the repository, inspect formatting and run `git diff --check`. Record commands, results, failures and omitted checks.

For [uncommitted work](local-cli.md#review-uncommitted-files), skip the commit relay. List the actual files and decisive inputs. Preserve prior bytes when attribution or a precise delta matters. Keep edits with the author.

For an authorized Git relay, record the original base and commit the isolated change as C1. Preserve each revision separately. Before each handoff and commit:

1. Verify the actual root, branch, HEAD, staged, unstaged and untracked changes. Inspect both `git diff --cached` and `git diff`, including untracked content relevant to the task. Preserve unrelated work and coordinate exclusive access.
2. Stage only exact paths or hunks. Never stage the whole tree. Check the entire staged diff before an ordinary commit. With unrelated staged files elsewhere, `git commit --only -- <paths>` is appropriate only when the entire working contents of every named path belong to this round.
3. If a target already has unrelated staged changes, isolate them first. If safe isolation is impossible, record the conflict, use report-only review and retain the pending work. Never discard others' changes. A non-Git folder has no commit relay. Bind it to its real path and stable material versions.

## 4. Review the implementation and evidence

Start a fresh implementation session even when the proposal reviewer is available. Give the [handoff](handoff.md) with the original request, approved constraints and the exact base..C1 or scoped worktree version. For the CLI put the constraints in `--handoff`. Do not include the author's assessment or pass claims. Verify conformance to agreed decisions and report new counterexamples. When there was no design review, challenge the direction first.

Read the actual change and follow its callers and data through to the observable result. Check invariants on both sides of guards, errors, cancellation, timeouts, concurrency, resource release, old data, restarts, deduplication and readback as applicable. Test boundary values and negative cases. Check whether evidence describes the same event, revision and runtime. Separate static inference, local reproduction and observed operation. Seek disconfirming evidence.

Classify each decisive claim as independently verified, comparison only or unverified. Cite the evidence, provenance of copies and gaps. The author's checks cannot substitute for independent access. Distinguish evidence coverage from repair status. With limited access name the smallest missing check. A failed delivery yields no verdict.

- With no substantive defect, leave the workspace intact and report the covered target.
- For each finding give severity, trigger, impact, location, evidence and a remedy. If authorized to repair, fix only unambiguous in-scope defects, verify and make one exact local commit C2. A document review permits at most authorized document fixes. Avoid stylistic churn, implementation of a pending design and unrelated changes. Report architectural disputes or ambiguous requirements for a decision.
- Keep the original report. The other party independently adjudicates each finding as confirmed, refuted or unverifiable. Check both C1..C2 and base..C2. An incorrect fix needs evidence and an isolated correction C3, followed by independent review. For each later revision repeat with the last target and full range. After interruptions recheck the actual index, worktree, commits, pending repairs and receipts before resuming. Never create a duplicate commit to resume.
- Count the first review as round 1 and each substantive handoff as another round. Allow five per implementation batch including its single-batch final. Retries or supplemental evidence for the same target and review round are separate attempts. Preserve IDs and the prior findings. At the cap, stop edits and report the remaining decision, risk and any unverified last revision.

## Final decision

For each delivery tracked above, require a fresh independent review of the earliest baseline through the final candidate. The reviewer must exercise the decisive combined scenarios. Until then report which batches passed and which full review is missing. Reuse a clean independent review only for the same full range, candidate, constraints, runtime inputs and unchanged decisive evidence. After a change, retain unaffected checks, verify the delta and repeat affected combinations in the full review. A single-batch final continues the implementation count after approval. A combined final starts at 1 and has a separate three-round limit. Every new fix still needs independent acceptance of its delta and the whole result.

Wait for actual results before writing a verdict. If a decisive check is pending, only compared or unverified, mark coverage for that scope `limited` and withhold approval. A planned operational step leaves readiness unverified even if the code alone passed.

Record acceptance in the disposition. An unchanged approval needs no extra notification unless the channel requires one. Send revised work, changed constraints or decisive new evidence back for verification. When the reviewer made a repair and the other party accepted the delta and whole result, stop unless further edits, disputes or required finals remain.

Confirm final revision, required reviewers, actual coverage and disposition of every issue. Resolve disagreement on evidence or obtain an explicit decision. A waiver is not an independent pass. Report missing decisions and pending reviews as such. Follow the selected archive policy, verify the records and preserve previous attempts. Check the release target against the reviewed version. For a strict delivery run the [local gate](archive.md#record-and-gate) against the exact commit before each release. Stop on failure. Publishing code, deployment, production writes, transactions and external messages require their own authority.
