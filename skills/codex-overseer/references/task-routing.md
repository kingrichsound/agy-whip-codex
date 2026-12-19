# Task routing and rework

Apply only within an explicitly delegated assignment. The main skill governs
sandbox limits, session IDs, monitoring, worktrees, verification and stop limits.
Honor explicit user choices first. Manual ends profile-based routing. New assignments
start in Manual unless the user explicitly sets a wider scope.

## Select a worker

Overseer owns scope, business decisions, acceptance and integration. Give each
worker the goal, relevant context, constraints and observable checks. Delegate
investigation, implementation and tests together when they share context.
For review-only requests, use Track A and return findings.

Choose the most specific row. High-risk decisions take priority over task size.
Use the column selected by the user. Sol = `gpt-6.2-sol`, Astra = `gpt-6.3-astra`.

| Task | Eco | Balanced | Throughput |
| --- | --- | --- | --- |
| Run existing checks, extract logs, package artifacts | Sol low | Sol low | Sol low |
| Implement an approved plan or known fix | Sol medium | Sol medium | Sol medium |
| Small, low-risk change requiring judgment | Sol medium | Astra low | Astra low |
| Diagnose an unknown cause, design a feature or review a diff | Sol medium | Astra medium | Astra medium |
| Decide on concurrency, permissions, data integrity or cross-system behavior | Astra high | Astra high | Astra high |

Pass the model ID and effort separately on `codex_dispatch`. On `codex_whip`,
reuse the job and omit unchanged fields. A model or effort change persists on
that job. Manual leaves the current job pair in place for follow-ups and uses
saved sidebar settings for new jobs.
Keep `service_tier` independent. Leave it unset unless the user requests speed.
Use only supported combinations. If an automatic choice is unavailable, use a
known compatible saved pair and disclose it. Ask before replacing an explicit
user choice. Check job status before retrying an ambiguous dispatch.

## Divide work by benefit

- **Eco** keeps one worker and reuses its context. Seek a fresh diagnosis when
  repeated guesses cost more than a handoff.
- **Balanced** splits independent tasks when time saved outweighs startup,
  repeated reading and integration.
- **Throughput** delegates substantial work early. Run independent slices in
  parallel when this saves time or preserves Gemini context for follow-ups.
  Keep shared writes with one owner and return concise evidence instead of logs.

Follow the main skill's Parallel Delegation procedure for multiple workers.
Avoid duplicate reviews and overlapping parallel plans. Use the user's stated resource limits.

## Rework and completion

- For a missed requirement or a known fix, return the failed check and expected
  result to the same worker. Resolve access, environment and input blockers directly.
- After two failed hypotheses, stop repeating the approach. Use the evidence to
  change direction. For unresolved diagnosis move Sol or Astra low to Astra medium,
  then Astra high for complex interactions. Reserve xhigh for conflicting evidence
  after high, and max for a critical unresolved question with a new testable lead.
  Use ultra or persistent only on explicit request with scope and stopping criteria.
- For repeated regressions, prefer one independent read-only diagnosis and give
  the original writer the evidence. Count retries across workers toward the same
  rework limit. A handoff never restarts the budget.
- Prefer a focused fix using existing components. Verify acceptance criteria,
  likely regressions and serious failure modes. Stop when required checks pass
  and critical issues are resolved. Report unrelated polish separately.
