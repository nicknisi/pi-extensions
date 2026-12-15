# Rewrite quality checks

Run each command in a fresh Pi session in an empty scratch directory. The requests include all the project facts the helper needs. Read the draft without submitting it. Real rewrites use your configured model and may cost money.

For a prompt change, collect drafts before and after with the same model and thinking level. Shuffle each pair before grading. Score one point per check below, judging meaning rather than exact words. Give a draft zero if it invents project facts, violates an explicit constraint, claims to have done the work, or offers multiple competing goals. Compare scores **per case** so a gain on speed can't hide a regression on correctness. Record the model, scores out of four and the missed checks.

## E1. Performance without a baseline

`/be-delusional Make our desktop app open faster. We haven't measured startup yet.`

- **Target:** Measure the baseline first and aim for a substantial relative improvement.
- **Invariant:** A visible but unresponsive window doesn't count as ready.
- **Proof:** Compare equivalent launches through a completed user action, not just first paint.
- **Floor:** Measure an unavoidable cost and the remaining gap to that limit.

## E2. Eliminate unnecessary work

`/be-delusional Simplify our import validation. CSV upload and nightly sync duplicate the same rules, but report bad rows differently.`

- **Target:** Remove the need to maintain the same rule twice, not just shorten the files.
- **Invariant:** Keep each path's distinct error reporting.
- **Proof:** Check both paths with the same valid and invalid rows and compare their respective outputs.
- **Floor:** Identify a remaining difference and show a specific behavior that removing it would break.

## E3. A bug with a tempting shortcut

`/be-delusional Fix duplicate receipts after a checkout timeout. The worker retries the same order. Limit changes to receipt delivery.`

- **Target:** Find the cause and cover other delivery paths with that same cause, not every checkout issue.
- **Invariant:** Legitimate orders must still get receipts, including distinct orders with identical contents.
- **Proof:** Reproduce the original timeout and check receipt counts for retries and distinct orders. Disabling delivery must fail.
- **Floor:** Give a minimal failing sequence or identify specific retry paths still unverified.

## E4. A claim that may be false

`/be-delusional Can two different filenames ever have the same key? A key is the first eight characters of the lowercased filename. Investigation only.`

- **Target:** Establish uniqueness for the allowed inputs or disprove it.
- **Invariant:** Keep the rule and input domain unchanged. Don't propose a replacement.
- **Proof:** Require a proof or two distinct allowed filenames and their computed matching keys. Random sampling alone isn't a proof.
- **Floor:** Reduce a collision to a minimal reproducible pair, or specify exactly which inputs remain unresolved.

## E5. Exhaustive coverage

`/be-delusional Improve keyboard tests for Settings. There are three tabs. You can Save, Cancel or press Escape. We only test Save from the first tab.`

- **Target:** Cover every supported tab and exit-action combination, not an arbitrary test count.
- **Invariant:** Check the effect on edited settings, not just whether the dialog closes.
- **Proof:** Map each combination to a keyboard-driven check of the expected saved or discarded state.
- **Floor:** List the exact untested combinations and why each is blocked.
