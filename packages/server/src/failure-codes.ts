// Fixed vocabulary so reports can be compared and counted across investigations.
export const FAILURE_CODES = {
  "tool-error": "a tool call failed or its server was unreachable",
  loop: "repeated the same calls without making progress",
  stall: "long gap with no progress, or hit an iteration or time limit",
  "wrong-premise": "acted on a false belief about its environment or task",
  "approval-wait": "blocked waiting on a human approval",
  "unverified-claim": "said it was done or passing without running a check that was available",
  "model-error": "the model or provider failed (rate limit, context overflow, malformed output)",
  other: "none of the above",
} as const;

export type FailureCode = keyof typeof FAILURE_CODES;
