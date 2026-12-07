# Synthetic evaluation limitations

- Eight generator-known scenarios measure this closed corpus, not real-world investigator accuracy. Paired counts are descriptive; do not claim improvement from this small sample.
- The unchanged full trace runs twice before ablations to estimate nondeterministic code/root-cause disagreement. Two runs do not establish a stable distribution.
- The investigator receives the closed root-cause vocabulary so exact textual scoring is possible. This measures constrained classification, not open-ended diagnosis.
- The healthy negative control uses existing code `other` with root cause `no-failure`, because the current report schema requires a code and the vocabulary has no `none` value.
- `plausible_codes` and contradiction labels are fixed before classification. Unsupported/contradictory scores come from that generator metadata, never from a second model judge.
- Evidence-quote validity means only that the quote occurs in the exact pinned trace. It does not show that the quote supports the assigned code or that the root cause is right.
- Redaction preserves events and shared event types. Some scenarios retain redundant signals: an approval event type survives decisive-field redaction, tool-output removal is a no-op when no tool exists, and timing removal is the decisive ablation for the long-stall scenario.
- Live runs require the existing registered investigator, a reachable TrueForge, explicit plan/cost approval, `--live`, and `AGENTLENS_EVAL_APPROVED=1`. Without them, model evaluation is blocked; deterministic tests are not model results.
- The approved budget is a local stop condition, not a provider-side spending cap. The runner requires complete usage, applies a per-run token allowance, and stops further calls at the ceiling, but the final in-flight provider call can cross it.
- Runtime directories contain sanitized report arguments, predictions, scores, model/runtime settings and token usage, but no investigator transcripts or provider credentials. They stay local and ignored by git.
