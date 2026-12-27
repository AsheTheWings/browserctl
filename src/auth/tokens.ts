// Client tokens: 256 random bits shown once, stored only as SHA-256 hashes, compared in constant time.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { BrowserctlError } from '../errors.ts';
import { Serializer, readJson, writeJson } from '../state/files.ts';

export interface ClientRecord {
  name: string;
  sha256: string;
  createdAt: string;
  profileNotes?: true;
  manageSessions?: true;
  loopback?: true;
  stateless?: true;
  cdp?: true;
  skipRecording?: true;
  liveView?: true;
  takeover?: true;
}

interface TokenFile {
  version: 1;
  clients: ClientRecord[];
}

export const CLIENT_NAME = /^[a-z][a-z0-9-]{0,62}$/;
/** Actors the audit log records that are not clients: the operator through the admin command, and the server. */
export const RESERVED_NAMES = new Set(['admin', 'browserctl']);
const TOKEN_PREFIX = 'bctl_';

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export class TokenStore {
  readonly #path: string;
  readonly #serializer = new Serializer();
  #clients: ClientRecord[] = [];
  #revokedListeners: Array<(name: string) => void> = [];

  constructor(stateDirectory: string) {
    this.#path = join(stateDirectory, 'tokens.json');
  }

  async load(): Promise<void> {
    let file: TokenFile | undefined;
    try {
      file = await readJson<TokenFile>(this.#path);
    } catch {
      throw new BrowserctlError('internal', 'tokens.json in the state directory is unreadable or malformed');
    }
    const clients = file?.clients ?? [];
    const valid = (client: ClientRecord) =>
      typeof client === 'object' && client !== null && typeof client.name === 'string' && /^[0-9a-f]{64}$/.test(String(client.sha256)) &&
      typeof client.createdAt === 'string' && (client.profileNotes === undefined || client.profileNotes === true) &&
      (client.manageSessions === undefined || client.manageSessions === true) &&
      (client.loopback === undefined || client.loopback === true) &&
      (client.stateless === undefined || client.stateless === true) &&
      (client.cdp === undefined || client.cdp === true) &&
      (client.skipRecording === undefined || client.skipRecording === true) &&
      (client.liveView === undefined || client.liveView === true) &&
      (client.takeover === undefined || client.takeover === true);
    const nameable = (client: ClientRecord) => CLIENT_NAME.test(client.name) && !RESERVED_NAMES.has(client.name);
    if (
      !Array.isArray(clients) ||
      !clients.every((client) => valid(client) && nameable(client)) ||
      new Set(clients.map((client) => client.name)).size !== clients.length
    ) {
      throw new BrowserctlError('internal', 'tokens.json in the state directory is malformed');
    }
    this.#clients = clients;
  }

  /** Create a client and return its token; the token is never stored or shown again. */
  create(name: string, now = new Date(), options: { liveView?: boolean } = {}): Promise<string> {
    return this.#serializer.run(async () => {
      if (!CLIENT_NAME.test(name)) throw new BrowserctlError('invalid_request', 'a client name is lower-case letters, digits, and hyphens');
      if (RESERVED_NAMES.has(name)) throw new BrowserctlError('invalid_request', `${name} is reserved for browserctl's own audit records`);
      if (this.#clients.some((client) => client.name === name)) throw new BrowserctlError('conflict', `client ${name} exists`);
      const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
      const record: ClientRecord = {
        name,
        sha256: hashToken(token).toString('hex'),
        createdAt: now.toISOString(),
        ...(options.liveView && { liveView: true as const }),
      };
      const clients = [...this.#clients, record];
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
      return token;
    });
  }

  list(): Array<{ name: string; createdAt: string }> {
    return this.#clients.map(({ name, createdAt }) => ({ name, createdAt }));
  }

  has(name: string): boolean {
    return this.#clients.some((client) => client.name === name);
  }

  canWriteProfileNotes(name: string): boolean {
    return this.#clients.some((client) => client.name === name && client.profileNotes === true);
  }

  setProfileNotes(name: string, allowed: boolean): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.map((client) => {
        if (client.name !== name) return client;
        const { profileNotes: _profileNotes, ...identity } = client;
        return { ...identity, ...(allowed && { profileNotes: true as const }) };
      });
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
    });
  }

  canManageSessions(name: string): boolean {
    return this.#clients.some((client) => client.name === name && client.manageSessions === true);
  }

  setManageSessions(name: string, allowed: boolean): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.map((client) => {
        if (client.name !== name) return client;
        const { manageSessions: _manageSessions, ...identity } = client;
        return { ...identity, ...(allowed && { manageSessions: true as const }) };
      });
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
    });
  }

  canAccessLoopback(name: string): boolean {
    return this.#clients.some((client) => client.name === name && client.loopback === true);
  }

  setLoopback(name: string, allowed: boolean): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.map((client) => {
        if (client.name !== name) return client;
        const { loopback: _loopback, ...identity } = client;
        return { ...identity, ...(allowed && { loopback: true as const }) };
      });
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
    });
  }

  isStateless(name: string): boolean {
    return this.#clients.some((client) => client.name === name && client.stateless === true);
  }

  setStateless(name: string, allowed: boolean): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.map((client) => {
        if (client.name !== name) return client;
        const { stateless: _stateless, ...identity } = client;
        return { ...identity, ...(allowed && { stateless: true as const }) };
      });
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
    });
  }

  canAccessCdp(name: string): boolean {
    return this.#clients.some((client) => client.name === name && client.cdp === true);
  }

  setCdp(name: string, allowed: boolean): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.map((client) => {
        if (client.name !== name) return client;
        const { cdp: _cdp, ...identity } = client;
        return { ...identity, ...(allowed && { cdp: true as const }) };
      });
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
    });
  }

  canSkipRecording(name: string): boolean {
    return this.#clients.some((client) => client.name === name && client.skipRecording === true);
  }

  setSkipRecording(name: string, allowed: boolean): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.map((client) => {
        if (client.name !== name) return client;
        const { skipRecording: _skipRecording, ...identity } = client;
        return { ...identity, ...(allowed && { skipRecording: true as const }) };
      });
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
    });
  }

  canViewLive(name: string): boolean {
    return this.#clients.some((client) => client.name === name && client.liveView === true);
  }

  setLiveView(name: string, allowed: boolean): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.map((client) => {
        if (client.name !== name) return client;
        const { liveView: _liveView, ...identity } = client;
        return { ...identity, ...(allowed && { liveView: true as const }) };
      });
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
    });
  }

  canTakeover(name: string): boolean {
    return this.#clients.some((client) => client.name === name && client.takeover === true);
  }

  setTakeover(name: string, allowed: boolean): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.map((client) => {
        if (client.name !== name) return client;
        const { takeover: _takeover, ...identity } = client;
        return { ...identity, ...(allowed && { takeover: true as const }) };
      });
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
    });
  }

  /** Revoke a client's token; its connections and dashboard sessions close through the revocation listeners. */
  revoke(name: string): Promise<void> {
    return this.#serializer.run(async () => {
      if (!this.has(name)) throw new BrowserctlError('not_found', `no client ${name}`);
      const clients = this.#clients.filter((client) => client.name !== name);
      await writeJson(this.#path, { version: 1, clients } satisfies TokenFile);
      this.#clients = clients;
      for (const listener of this.#revokedListeners) listener(name);
    });
  }

  onRevoked(listener: (name: string) => void): void {
    this.#revokedListeners.push(listener);
  }

  /** The client a presented token belongs to. Every stored hash is compared, each in constant time. */
  authenticate(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const presented = hashToken(token);
    let match: string | undefined;
    for (const client of this.#clients) {
      if (timingSafeEqual(presented, Buffer.from(client.sha256, 'hex')) && match === undefined) match = client.name;
    }
    return match;
  }
}

/** The bearer token of an Authorization header, if it has one. */
export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer ([A-Za-z0-9_-]{1,200})$/.exec(header ?? '');
  return match?.[1];
}
