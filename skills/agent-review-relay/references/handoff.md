# Independent handoff

Supply material the reviewer can actually access. Keep the user's original request and corrections separate from any author notes or unverified claims. Remove private data before sharing. Hash the exact supplied bytes, including any final newline. A digest identifies content and does not provide access to it.

## Copyable request

```text
Please independently review [request and corrections, verbatim where authorized].
Author / reviewer [roles]. Phase [proposal, implementation, final].
Batch / round / attempt [numbers]. Target [workspace and exact version].
Access [approved material or location, exact base..target and previous revision if any].
Permitted actions [report only by default]. Stop if the target or scope differs.
Prior findings and open questions [separate from the request].
Test assumptions and counterexamples against primary evidence. Do not delegate.
Return the reviewed version, findings with severity, reproduction and impact,
independent checks, comparisons only, unknowns, any edits and verification,
your verdict and the smallest checks still needed.
```

For a proposal, attach the exact text or an accessible revision and a digest. Challenge the design and evidence before implementation. Approval covers only the reviewed revision. For non-Git files, record hashes or stable versions and origin. If only supplied materials are accessible, state that limit. Never treat file inspection as proof of a Git range.

## Evaluate the receipt

- Record delivered, blocked, failed or unexpected workspace state separately from coverage and verdict. For each claim distinguish independently verified, cross-checked only and unverified. State who obtained any local copy and how its provenance was checked.
- Check concrete triggering conditions, impact, evidence and disposition. A successful process or a fix alone cannot approve a revision. Require independent acceptance of the exact final version, complete decisive evidence and no unresolved blocker for `pass`. With missing decisive evidence record `limited` and withhold approval. A proven defect can still warrant `needs_changes` alongside limited coverage. Use `needs_changes` for defects, `needs_user_decision` for a material tradeoff. Leave a missing decision unset.
- In a Git relay, verify the branch, pending files and parent chain. Only fix clear defects within explicit authority. Stage exact changes, inspect the staged diff and make at most one local commit. If B changes C1 into C2, A independently checks C1..C2 and base..C2. A further C3 needs B's check. If no edit authority exists, return findings for the author to fix. Preserve separate commits and unrelated changes.
- Allow up to 3 proposal rounds, 5 implementation rounds per batch including its final, and 3 combined-final rounds. Count retries or added evidence for the same version as attempts. Keep numbering across channels. Resume the exact session for follow-ups. Start an independent final with a fresh session and the complete range. When a limit is reached, list outstanding questions for the user. Do not silently continue or declare approval.

Example: for “Review the retention design before coding”, send the current design, version and relevant evidence to a second session with report-only authority. If the reviewer finds missing deletion criteria, revise the design and have the reviewer check the new version. Design approval alone does not authorize implementation.
