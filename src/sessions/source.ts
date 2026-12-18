// Shared session source resolution and capacity error formatting for MCP and the HTTP session API.

import { BrowserctlError } from '../errors.ts';
import type { ProfileStore } from '../profiles/store.ts';
import type { Providers } from '../providers/external.ts';
import { MANAGED_PROVIDER, parseBrowserSource, PROFILE_NAME, SOURCE_TYPES } from '../providers/sources.ts';
import { sessionProvider, type SessionManager, type Source } from './manager.ts';

export const SESSION_ID_PATTERN = /^s-[A-Za-z0-9_-]{12}$/;
export const MAX_WAIT_SECONDS = 60;
export const MAX_LOOPBACK_PORTS_PER_OPEN = 32;

function optionalWaitSeconds(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_WAIT_SECONDS) {
    throw new BrowserctlError('invalid_request', `wait_seconds must be an integer from 0 to ${MAX_WAIT_SECONDS}`);
  }
  return value;
}

function optionalLoopbackPorts(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LOOPBACK_PORTS_PER_OPEN) {
    throw new BrowserctlError('invalid_request', `loopback_ports must be an array of at most ${MAX_LOOPBACK_PORTS_PER_OPEN} TCP ports`);
  }
  const seen = new Set<number>();
  const ports: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1 || item > 65535) {
      throw new BrowserctlError('invalid_request', 'each loopback_ports entry must be an integer between 1 and 65535');
    }
    if (!seen.has(item)) {
      seen.add(item);
      ports.push(item);
    }
  }
  return ports;
}

async function resolveExplicitSource(
  browserSource: NonNullable<ReturnType<typeof parseBrowserSource>>,
  args: Record<string, unknown>,
  providers: Providers,
  profiles: ProfileStore,
  waitSeconds: number,
  loopbackPorts: number[],
): Promise<{ source: Source; waitSeconds: number; loopbackPorts: number[] }> {
  const explicitProvider = args.provider !== undefined;
  const provider = explicitProvider ? args.provider : MANAGED_PROVIDER;
  if (typeof provider !== 'string' || !PROFILE_NAME.test(provider)) throw new BrowserctlError('invalid_request', 'provider must be a name');
  const slot = args.slot;
  if (browserSource.type === 'existing') {
    if (provider === MANAGED_PROVIDER || slot !== undefined) {
      throw new BrowserctlError('invalid_request', 'existing requires an explicit attach provider without a slot');
    }
    if (loopbackPorts.length > 0) {
      throw new BrowserctlError('invalid_request', 'loopback_ports is not supported for existing browser attachments');
    }
  }
  if (slot !== undefined && (provider === MANAGED_PROVIDER || typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0)) {
    throw new BrowserctlError('invalid_request', 'slot must be a non-negative integer on an external provider');
  }
  if (!explicitProvider && browserSource.type === 'profile') {
    const saved = await profiles.get(browserSource.name);
    return { source: { kind: 'profile', profile: browserSource.name, ...(saved.provider && { runtime: saved.provider }) }, waitSeconds, loopbackPorts };
  }
  if (provider === MANAGED_PROVIDER) {
    return { source: browserSource.type === 'profile' ? { kind: 'profile', profile: browserSource.name } : { kind: 'ephemeral' }, waitSeconds, loopbackPorts };
  }
  if (providers.isManagedRuntimeConfigured(provider)) {
    if (browserSource.type === 'existing') throw new BrowserctlError('invalid_request', `provider ${provider} does not offer existing sessions`);
    return {
      source: browserSource.type === 'profile'
        ? { kind: 'profile', profile: browserSource.name, runtime: provider, ...(slot !== undefined && { slot }) }
        : { kind: 'ephemeral', runtime: provider, ...(slot !== undefined && { slot }) },
      waitSeconds,
      loopbackPorts,
    };
  }
  return { source: { kind: 'provider', provider, browserSource, ...(slot !== undefined && { slot }) }, waitSeconds, loopbackPorts };
}

export async function resolveSessionSource(
  args: Record<string, unknown>,
  providers: Providers,
  profiles: ProfileStore,
): Promise<{ source: Source; waitSeconds: number; loopbackPorts: number[] }> {
  const waitSeconds = optionalWaitSeconds(args.wait_seconds);
  const loopbackPorts = optionalLoopbackPorts(args.loopback_ports);
  if (args.source !== undefined) {
    if (args.profile !== undefined || args.ephemeral !== undefined || Object.keys(args).some((key) => !['source', 'provider', 'slot', 'wait_seconds', 'loopback_ports'].includes(key))) {
      throw new BrowserctlError('invalid_request', 'source accepts only provider, slot, wait_seconds, and loopback_ports alongside it');
    }
    const browserSource = parseBrowserSource(args.source);
    if (!browserSource) throw new BrowserctlError('invalid_request', 'source must be ephemeral, existing, or a profile with a valid name');
    return resolveExplicitSource(browserSource, args, providers, profiles, waitSeconds, loopbackPorts);
  }
  if (Object.keys(args).some((key) => !['profile', 'ephemeral', 'provider', 'slot', 'wait_seconds', 'loopback_ports'].includes(key))) {
    throw new BrowserctlError('invalid_request', 'give only profile, ephemeral, provider, slot, wait_seconds, or loopback_ports');
  }
  if (args.profile !== undefined && args.ephemeral !== undefined) {
    throw new BrowserctlError('invalid_request', 'give either profile or ephemeral, not both');
  }
  if (args.profile === undefined && args.ephemeral === undefined && args.provider === undefined) {
    throw new BrowserctlError('invalid_request', 'give source, profile, ephemeral, or provider');
  }
  if (args.slot !== undefined && args.provider === undefined) throw new BrowserctlError('invalid_request', 'slot needs a provider');
  if (args.profile !== undefined) {
    if (typeof args.profile !== 'string' || !PROFILE_NAME.test(args.profile)) throw new BrowserctlError('invalid_request', 'profile must be a name');
    return resolveExplicitSource({ type: 'profile', name: args.profile }, args, providers, profiles, waitSeconds, loopbackPorts);
  }
  if (args.ephemeral !== undefined) {
    if (args.ephemeral !== true) throw new BrowserctlError('invalid_request', 'ephemeral must be true');
    return resolveExplicitSource({ type: 'ephemeral' }, args, providers, profiles, waitSeconds, loopbackPorts);
  }
  if (typeof args.provider !== 'string' || !PROFILE_NAME.test(args.provider)) throw new BrowserctlError('invalid_request', 'provider must be a name');
  if (args.provider === MANAGED_PROVIDER) {
    throw new BrowserctlError('invalid_request', 'provider managed requires ephemeral: true, profile, or source');
  }
  if (args.slot !== undefined && (!Number.isInteger(args.slot) || (args.slot as number) < 0)) {
    throw new BrowserctlError('invalid_request', 'slot must be a non-negative integer');
  }
  return { source: { kind: 'provider', provider: args.provider, ...(args.slot !== undefined && { slot: args.slot as number }) }, waitSeconds, loopbackPorts };
}

export function capacityFailure(
  source: Source,
  message: string,
  sessions: SessionManager,
  providers: Providers,
): Record<string, unknown> {
  const provider = sessionProvider(source) ?? MANAGED_PROVIDER;
  const managedCapacity = sessions.managedCapacity();
  const state = provider === MANAGED_PROVIDER ? undefined : providers.states().find((entry) => entry.name === provider);
  const capacity = provider === MANAGED_PROVIDER ? managedCapacity : state?.capacity;
  const alternatives: Array<Record<string, unknown>> = [];
  if (provider !== MANAGED_PROVIDER && managedCapacity.available > 0) {
    alternatives.push({ provider: MANAGED_PROVIDER, available: managedCapacity.available, sources: SOURCE_TYPES });
  }
  for (const entry of providers.states()) {
    if (entry.name === provider || !entry.reachable) continue;
    if (entry.capacity && entry.capacity.available === 0) continue;
    alternatives.push({
      provider: entry.name,
      ...(entry.capacity && { available: entry.capacity.available }),
      sources: providers.inventory(entry.name).sources,
    });
  }
  return {
    error: 'capacity',
    message,
    provider,
    ...(capacity && { capacity }),
    alternatives,
  };
}
