import type { AblationArm } from "./ablations.js";
import { contentHash } from "./hash.js";

export function syntheticRunIdentity(corpusId: string, scenarioId: string, arm: AblationArm, repeat: 0 | 1, traceSha256: string) {
  const run_id = `${scenarioId}/${arm}/${repeat}`;
  return {
    run_id,
    snapshot_id: contentHash(["synthetic-snapshot", corpusId, scenarioId, arm, traceSha256]),
    investigation_id: `eval-${contentHash(["synthetic-investigation", corpusId, run_id, traceSha256])}`,
  };
}
