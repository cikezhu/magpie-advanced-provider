import { randomUUID } from "node:crypto";
import { handleServiceRequest } from "../lib/service-api.ts";
import { createHooks, type HostInput, type ProviderHooks } from "../lib/provider-plugin.ts";
import { prepareRuntime, type ProviderOptions, type ProviderRuntime } from "../lib/provider-runtime.ts";
import type { ServiceClient } from "../lib/service-contract.ts";

const snapshots = new WeakMap<ProviderOptions, { options: ProviderOptions; revision: string; registrationRevision: string; runtime: ProviderRuntime }>();

function snapshot(options: ProviderOptions) {
  let current = snapshots.get(options);
  if (!current) {
    current = { options, revision: randomUUID(), registrationRevision: randomUUID(), runtime: prepareRuntime(options) };
    snapshots.set(options, current);
  }
  return current;
}

export function activateRuntime(options: ProviderOptions): ProviderRuntime {
  const { runtime } = snapshot(options);
  runtime.activate();
  return runtime;
}

export async function runtimeHooks(slot: number, input: HostInput, options: ProviderOptions = {}): Promise<ProviderHooks> {
  const current = snapshot(options);
  const runtime = current.runtime;
  const state = { current } as Parameters<typeof handleServiceRequest>[1];
  const origin = "http://127.0.0.1:37461";
  const manifest = { registrationRevision: state.current.registrationRevision, slots: runtime.slots };
  const client: ServiceClient = {
    origin,
    manifest,
    request: (request) => handleServiceRequest(request, state),
  };
  return createHooks(slot, input, client);
}

export function retireRuntime(options: ProviderOptions): Promise<void> {
  return snapshots.get(options)?.runtime.retire() ?? Promise.resolve();
}

const primary = (input: HostInput, options?: ProviderOptions) => runtimeHooks(0, input, options);
export default Object.assign(primary, { server: primary });
export const Provider02 = (input: HostInput, options?: ProviderOptions) => runtimeHooks(1, input, options);
export const Provider03 = (input: HostInput, options?: ProviderOptions) => runtimeHooks(2, input, options);
