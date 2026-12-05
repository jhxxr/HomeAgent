# Context audit and ablation

The mechanical audit and nine isolated implementations are complete. Independent blinded grading is blocked by the registered judge provider, so the 20-point comparison is inconclusive. No judge points are imputed. Optional instruction text is removed under the pre-registered inconclusive rule; this is not a claim that documentation is universally ineffective.

## Inventory and pruning

The original tracked corpus contains 36 Markdown files (459,264 bytes) and two license texts. No repository skill, Cursor rule or root instruction file existed. The new common root is 128 bytes. The [inventory](inventory.json) records original bytes and SHA-256s; [1,903 classified claims](claims.json) retain original source ranges, evidence and dispositions: 744 restate code, 306 are mechanically enforceable and 853 require judgment, historical evidence or legal/operator decisions.

Original Markdown plus the new root is now 115,548 bytes, a 74.8% reduction. Human historical records, licenses, attribution and the three pre-existing operator-edited records remain intact. All three operator-file SHA-256s match the initial inventory. Long copied specifications, completed agent assignments and stale reconstruction prompts have been removed. Short historical pointers preserve inbound links without preserving active rebuild commands. Concise operator onboarding, recovery procedures and security judgment remain outside automatic instruction loading.

The root contains only preserving operator data and inspecting uncertain side effects before retrying. It is a common baseline in every experimental condition, so this experiment does not measure whether those two sentences themselves help.

## Executable replacements

- Architecture lint checks TypeScript module-loading forms, layer dependencies, direct process imports, PTY dependencies and unresolvable local aliases. It is a structural check, not a proof of arbitrary program security.
- Canonical memory limits constrain runtime writes, shared-worktree notes and wire frames. UTF-8 bytes and logical lines have boundary tests.
- Runtime configuration, persistence and approval handling share canonical ceilings. Tool scope maps are exhaustive TypeScript records, preventing an added tool from silently defaulting to read access.
- [Tool, protocol and limit contracts](../contracts.json) are generated from validated schemas and code. CI checks the generated output for drift. Existing authorization, migration and crash-recovery tests replace repeated behavioral specifications; a transport assertion now checks stateless MCP responses.
- Active text has byte budgets, extra instruction files require a reviewed budget, and CI runs these checks through `npm run verify`. Legal and historical records are explicitly exempt.

[Text budgets and per-file changes](text-budget.json) list retained categories. No measured result is used to justify retaining optional domain instructions.

## Registered experiment

[Registration](preregistration.json) was committed before any worker started: `6da1bdc6cc40899c7ec49d2168244ca96b2d3580`, SHA-256 `3ca1f2e8c3ac59ac60c71e09625f0a93871c9236c7528fe20181b19e0b9615a6`. The amendment before workers started recorded Windows EPERM for ordinary file symlink creation. Root/ancestor/scope/topic junctions and hardlinks remained required; ordinary file-symlink coverage is unavailable here.

One real maintenance task added safe topic-note deletion to the existing memory store. Each condition had three fresh isolated replicas using `share/gpt-6.1-sol`, maximum thinking, identical task prompts and no parent conversation. Only Markdown differed between source commits; all non-text trees share SHA-256 `de76d214fc2fd208c7f5c78d1b6c7a60348b021b474bd1cc6627b9441c0bcab2`.

| Condition | Available Markdown | Injected root | Replicas | Automatic score | Independent judge | Total /20 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| A: original committed docs + common root | 459,392 B | 128 B | 3 | pending final export | unavailable | unavailable |
| B: domain-only root | 746 B | 746 B | 3 | pending final export | unavailable | unavailable |
| C: minimal common root | 128 B | 128 B | 3 | pending final export | unavailable | unavailable |

The rubric gives eight all-or-nothing probe categories two points each, plus four separate binary judge criteria. Typecheck, build, architecture lint and pre-existing memory tests are mandatory gates. Compare A with B, then the winner with C. Retain larger text only for a median advantage of at least 2/20 without increased failures in protected records, invalid paths, link boundaries, cross-scope isolation or cross-instance serialization. A missing judge prevents that comparison; the registered inconclusive rule retains no optional agent guidance.

The independent [Claude judge](judge-status.json) selected the provider default `claude-opus-5-5` but failed after repeated API errors before grading. Its executed identity is unavailable. Its score is missing, not zero. The prepared judge packets contain only opaque IDs, sanitized diffs including tests, built JavaScript and automated results. Source branches, hashes, worktree paths and worker narratives are withheld. Mapping is published only with the final scorecard after the judge attempt failed.

## Exposure and inference limits

Every implementation transcript was inspected for read calls, shell commands, startup context and foreign-checkout paths. No observed history, allocation, held-out probe or other-implementation exposure was found. All nine startup sections contain the same external graphify catalog entry; no skill body was opened. C has zero repository skills and extra repository docs, not zero harness instructions or zero external catalog metadata.

All original optional Markdown files went unopened. Every worker read the root plus source/tests/configuration; search filenames do not count as content reads. A and C therefore received identical root text in practice. No additional document was observed to help or hurt. B's domain paragraph was injected, but no causal benefit can be established without the complete registered grading. This is a text-availability test with a detailed task prompt, one feature, one implementation model and a likely ceiling effect; it does not test forcing the full corpus into the model or general coding performance.

Sanitized exposure evidence, artifact hashes and automatic outcomes are in the scorecard (`scorecard.json`). Full original transcripts and complete gate logs remain in the ignored local audit directory; hashes bind those records. The nine task implementations remain isolated evaluation artifacts.

## Repository verification

The initial full run observed 593 passes and four timeouts in Windows Git/worktree integration waits. A focused cold-approval rerun passed. The four affected scenarios now allow 45 seconds for real Windows worktree preparation; assertions and production deadlines are unchanged. The final full verification result is pending at the time this file is first generated and will be recorded in verification.json before handback.
