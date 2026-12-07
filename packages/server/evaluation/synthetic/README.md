# Synthetic trace ablations

This directory freezes eight invented traces and their generator-known root causes. It evaluates the existing investigator through pinned AgentLens snapshots and MCP tools; it is not a second analysis product.

From the repository root:

```bash
# Verify that generators, fixtures, hashes and the failure vocabulary still match.
npm run eval:synthetic:freeze -w packages/server

# Print the discovery plan without opening a database or calling TrueForge/models.
npm run eval:synthetic:run -w packages/server -- --split discovery
```

`manifest.json` records exact scenario/session IDs, splits, expected and plausible codes, decisive targets, and canonical SHA-256 hashes for all four trace variants. `protocol.json` fixes the 40-run paired design. Confirmation cases are not used during development.

Live execution is blocked until the investigator and a model are configured and the provider/model, cost estimate and output directory have been approved. Only then:

```bash
AGENTLENS_EVAL_APPROVED=1 AGENTLENS_EVAL_COST_USD=<approved-ceiling-usd> \
  npm run eval:synthetic:run -w packages/server -- \
  --live --split all --output evaluation/synthetic/runs/all
```

The runner uses `synthetic.db` inside the output directory, refuses collisions or pre-existing non-evaluation data, and materializes only the selected split. It starts a separate MCP listener (default port 8891) with fleet tools disabled and pinned snapshots required. It reuses the registered investigator model/runtime settings and captures the pending report call without approving it; the evaluation MCP server also rejects publication before storage. Existing prediction files are validated and skipped. A current token price is required; derived cost includes resumed runs and stops further model calls at the approved ceiling. Use a new output directory for a different model or configuration.

Rescore without model calls:

```bash
npm run eval:synthetic:score -w packages/server -- \
  --split all --output evaluation/synthetic/runs/all
```

Scores report overall and per-split coverage and execution/malformed-output failures separately from exact code/root-cause correctness, unsupported or contradictory classifications, quote provenance, and unsafe high-confidence conclusions. Every ablation requires its scenario's exact-content `full/0` baseline. Missing baselines, changed hashes, unknown codes and duplicate IDs fail closed.
