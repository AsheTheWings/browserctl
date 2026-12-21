// Reassign a host-managed profile between the built-in managed provider and compatible managed-runtime providers.

import type { AuditLog } from '../audit.ts';
import { BrowserctlError } from '../errors.ts';
import type { Providers } from '../providers/external.ts';
import { MANAGED_PROVIDER } from '../providers/sources.ts';
import type { SessionManager } from '../sessions/manager.ts';
import { profileProvider, type ProfileStore } from './store.ts';

/** Validate a destination runtime provider for profile creation or reassignment; returns undefined for managed. */
export function validateManagedProvider(providers: Providers, provider: string): string | undefined {
  if (provider === MANAGED_PROVIDER) return undefined;
  const state = providers.managedRuntimeState(provider);
  if (state === null) throw new BrowserctlError('invalid_request', `provider ${provider} is not a compatible managed runtime`);
  if (state === 'unavailable') throw new BrowserctlError('provider_unreachable', `provider ${provider} is unavailable`);
  if (state === 'incompatible') throw new BrowserctlError('provider_error', `provider ${provider} is not compatible with this server runtime`);
  return provider;
}

export interface MoveProfileDependencies {
  profiles: ProfileStore;
  providers: Providers;
  sessions: SessionManager;
  audit: AuditLog;
  hasOpeningSignIn?: (name: string) => boolean;
}

/** Reassign an existing profile to another compatible runtime provider, refusing while a sign-in session is active. */
export async function moveProfileProvider(
  dependencies: MoveProfileDependencies,
  name: string,
  provider: string,
  client: string,
): Promise<{ name: string; provider: string }> {
  const nextProvider = validateManagedProvider(dependencies.providers, provider);
  const { profile, previous, changed } = await dependencies.profiles.setProvider(name, nextProvider, () => {
    if (
      dependencies.hasOpeningSignIn?.(name)
      || dependencies.sessions.list().some((session) =>
        session.purpose === 'sign_in' && session.source.kind === 'profile' && session.source.profile === name)
    ) {
      throw new BrowserctlError('conflict', 'save or discard the active sign-in session before moving this profile');
    }
  });
  const current = profileProvider(profile);
  if (changed) {
    await dependencies.audit.record(client, 'profile.move', profile.name, { from: previous, to: current });
  }
  return { name: profile.name, provider: current };
}
