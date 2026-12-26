# Optional asynchronous review

Use only an authorized channel and recipient through a compatible `agent-dispatch` installation. Follow its envelope, receipt, polling, stop and closure rules. Without it, use an authorized interactive handoff. No implicit email, follow-up or closure notice. Remote peers report only. A reachable local peer needs explicit write authority and exclusive worktree access. Recheck the branch, pending files, parent, diff and reported commit before accepting edits.

## Bind the request

Obtain permission to retain the formal record and [initialize it](archive.md) first. In a formal dispatch request place this binding on the first body line after the nine headers and blank line:

```text
Review-Binding-v1 review_id=<id> phase=<phase> round=<n> target=<commit|non-git> proposal_sha256=<sha256|none> required_reviewers=<r1,r2>
```

List the nonempty unique roles in ASCII order, including the recipient. Use a lowercase 64-digit digest only for proposals. Include the authorized [handoff](handoff.md). Bind the intended body digest before sending via `ledger begin-send --expected-body-sha256`. Require a verified single recipient without copies. Verify and record the actual send. Use independent request IDs and ledgers per peer. Keep transport retries separate from review rounds. Check for conflicting receipts and source trust before deciding. Reject malformed or folded headers. Do not reconstruct missing fields.

## Validate the decision

A delivered `dot` or `grok` review requires `dispatch_proof`. Local roles do not use this field. Require an exact target, unique accepted receipt, verified provenance, explicit `review_verdict: approved`, complete decisive evidence and a trusted-session confirmation for approval. Correlation alone is insufficient. Resolve changes requested as defects or a user decision. Record incomplete evidence as limited even if the sender approved.

- Prefer `mode: ledger`. Install compatible `agent-dispatch` with `accepted-receipt-v1` under the user's standard skills directory and trusted Python 3. The archive calls the installed `dispatch_tool.py accepted-receipt` using isolated Python. Supply the private ledger, verification result and exported original body paths according to the transport. Export with `--out-accepted-body` to a new 0600 file in a private 0700 folder. For sanitized retention, separate the original used to verify the receipt from the saved sanitized file.
- `manual_attested` is for independently revalidated historical or manual deliveries without a local ledger. Never bypass an existing ledger. It requires exact sent and accepted IDs and hashes, review, target, peer and session binding, explicit operator confirmation, source checks, unique match and clean census. If unavailable, use `unverified_non_pass` with a reason, non-verbatim retention and a null verdict.
- Set `required_reviewers` for multi-party reviews. Every required role must approve the same target. Never silently drop a blocking reviewer. Record explicit group changes under the archive contract. Same-round attempts cannot change membership. Recheck actual evidence before publishing, then stop the polling associated with that request.

For a ledger attempt supply the following object as the record's `dispatch_proof`, with a verified body as the record's `source` for verbatim retention. Supply `original_receipt_file` for non-verbatim retention only. Confirm trust independently before setting the boolean.

```json
{"mode":"ledger","ledger":"/absolute/private/ledger.json","verify_receipt_json":"/absolute/private/verified.json","task_slug":"sample_review","request_id":"request_1","trusted_session_confirmed":true}
```

## Rounds and write access

Use a separate task slug per phase, batch and peer. Start even a single-batch final with a new slug and fresh session. A transport limit of five rounds per slug is independent of the review limits. For example, a final may begin at transport round 1 and implementation round 3. Keep the review ID across phases and channels.

Include the request, corrections, phase, base, target, preserved work, authorized evidence, workspace permission, return format and stop conditions. Proposals and remote peers are always report-only. For an expressly authorized reachable local repair, arrange one writer. Snapshot branch, HEAD and pending files before sending. Pause local edits until receipt. Verify the same branch and pending state, then either an unchanged HEAD or one exact child with the claimed hash, scope and validation. If the state differs preserve the evidence and resolve the anomaly. Never give simultaneous writers the same tree.

A delivery requesting changes stays a request for changes even if the caller later accepts a repair. Record the reverse check separately. Local approval does not authorize a closure notice, cancellation or silent cleanup of an external review. Follow the transport's explicit authorization and closure contract. If the channel requires a human send or confirmation, do not simulate it.
