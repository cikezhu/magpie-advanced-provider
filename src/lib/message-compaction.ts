import { compactHistory, type CompactionCallbacks } from "./session-compaction.ts";
import type { Policy } from "./core.ts";
import type { JsonObject, Protocol } from "./types.ts";

// Chat Completions and Messages never invoke either native Responses method.
export function compactMessages(body: JsonObject, protocol: Exclude<Protocol, "responses">, policy: Policy, callbacks?: CompactionCallbacks) {
  return compactHistory(body, protocol, policy, callbacks);
}
