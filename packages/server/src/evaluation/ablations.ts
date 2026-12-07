export const ABLATED_ARMS = ["tool-output-removed", "timing-removed", "decisive-evidence-removed"] as const;
export const ABLATION_ARMS = ["full", ...ABLATED_ARMS] as const;
export type AblationArm = (typeof ABLATION_ARMS)[number];
export type AblatedArm = (typeof ABLATED_ARMS)[number];

export type SyntheticTrace = {
  session: Record<string, unknown>;
  turns: Record<string, any>[];
  events: {
    id: string;
    turn_id: string;
    thread_id: string | null;
    type: string;
    created_at: string | null;
    raw: Record<string, any>;
  }[];
  retries: Record<string, any>[];
};

export type TraceTarget =
  | { kind: "event-raw"; id: string; path: string[]; value?: unknown }
  | { kind: "turn"; id: string; path: string[]; value?: unknown }
  | { kind: "retries"; path: string[]; value?: unknown }
  | { kind: "timing" };

const TOOL_OUTPUT_PLACEHOLDER = "[REDACTED:tool-output]";
const decisivePlaceholder = (id: string) => `[REDACTED:decisive-evidence:${id}]`;

function removeTiming(trace: SyntheticTrace) {
  trace.session.created_at = null;
  trace.session.updated_at = null;
  for (const turn of trace.turns) {
    turn.created_at = null;
    turn.completed_at = null;
  }
  for (const event of trace.events) event.created_at = null;
  for (const retry of trace.retries) retry.gapSeconds = null;
}

function setPath(owner: Record<string, any>, path: string[], value: unknown, id: string) {
  if (!path.length || path.some((part) => ["__proto__", "prototype", "constructor"].includes(part))) {
    throw new Error(`Unsafe or empty decisive-evidence path for ${id}`);
  }
  let at = owner;
  for (const part of path.slice(0, -1)) {
    if (!Object.hasOwn(at, part) || at[part] === null || typeof at[part] !== "object") {
      throw new Error(`Missing decisive-evidence path ${path.join(".")} for ${id}`);
    }
    at = at[part];
  }
  const key = path.at(-1)!;
  if (!Object.hasOwn(at, key)) throw new Error(`Missing decisive-evidence path ${path.join(".")} for ${id}`);
  at[key] = value;
}

export function applyAblation(trace: SyntheticTrace, arm: AblationArm, targets: TraceTarget[]): SyntheticTrace {
  const out = structuredClone(trace);
  if (arm === "full") return out;
  if (arm === "tool-output-removed") {
    for (const event of out.events) {
      if (event.type === "tool.response") event.raw.content = TOOL_OUTPUT_PLACEHOLDER;
    }
    return out;
  }
  if (arm === "timing-removed") {
    removeTiming(out);
    return out;
  }
  if (arm !== "decisive-evidence-removed") throw new Error(`Unknown ablation arm: ${String(arm)}`);
  for (const target of targets) {
    if (target.kind === "timing") {
      removeTiming(out);
      continue;
    }
    if (target.kind === "retries") {
      if (!out.retries.length) throw new Error("Missing decisive-evidence retries");
      for (const retry of out.retries) setPath(retry, target.path, target.value !== undefined ? target.value : "[REDACTED:decisive-evidence:retries]", "retries");
      continue;
    }
    const owner = target.kind === "event-raw"
      ? out.events.find((event) => event.id === target.id)?.raw
      : out.turns.find((turn) => turn.id === target.id);
    if (!owner) throw new Error(`Missing decisive-evidence ${target.kind} id ${target.id}`);
    setPath(owner, target.path, target.value !== undefined ? target.value : decisivePlaceholder(target.id), target.id);
  }
  return out;
}
