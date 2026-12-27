// The browserctl command: `serve` runs the server; `admin` talks to a running server over its admin socket.

import { randomUUID } from 'node:crypto';
import { SeverityNumber, logs } from '@opentelemetry/api';
import { adminRequest } from './admin/socket.ts';
import { loadAdminConfig, loadServerConfig, type AdminConfig } from './config/config.ts';
import { ConfigError } from './config/schema.ts';
import { BrowserctlError, publicMessage } from './errors.ts';
import { BrowserctlServer } from './server/server.ts';
import { startTelemetry } from './telemetry/sdk.ts';
import { inSpan, instrument } from './telemetry/signals.ts';

const USAGE = `usage:
  browserctl serve
  browserctl admin tokens create <name> [--live-view]
  browserctl admin tokens list
  browserctl admin tokens revoke <name>
  browserctl admin tokens notes <name> allow|deny
  browserctl admin tokens sessions <name> allow|deny
  browserctl admin tokens loopback <name> allow|deny
  browserctl admin tokens stateless <name> allow|deny
  browserctl admin tokens cdp <name> allow|deny
  browserctl admin tokens skip-recording <name> allow|deny
  browserctl admin tokens live-view <name> allow|deny
  browserctl admin tokens takeover <name> allow|deny
  browserctl admin profiles move <name> <provider>
  browserctl admin sessions list
  browserctl admin sessions close <id> [--force]
  browserctl admin sessions check
  browserctl admin telemetry-probe`;

export interface Output {
  out(line: string): void;
  err(line: string): void;
}

const console_: Output = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

export interface Dependencies {
  startTelemetry: typeof startTelemetry;
}

export async function main(
  argv: string[],
  environment: Record<string, string | undefined>,
  output: Output = console_,
  dependencies: Dependencies = { startTelemetry },
): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === 'serve' && rest.length === 0) return await serve(environment, output, dependencies);
    if (command === 'admin') return await admin(rest, environment, output, dependencies);
    output.err(USAGE);
    return 2;
  } catch (error) {
    output.err(`browserctl: ${error instanceof ConfigError ? error.message : publicMessage(error)}`);
    return 1;
  }
}

async function serve(environment: Record<string, string | undefined>, output: Output, dependencies: Dependencies): Promise<number> {
  const config = loadServerConfig(environment);
  const telemetry = dependencies.startTelemetry(config.telemetry, 'browserctl-server');
  const server = new BrowserctlServer(config);
  try {
    await server.start();
  } catch (error) {
    await server.stop().catch(() => undefined);
    await telemetry.shutdown();
    throw error;
  }
  output.out(`browserctl: listening on ${config.listenAddress}:${server.port}`);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  await server.stop();
  await telemetry.shutdown();
  return 0;
}

type AdminCommand = { key: string; args: Record<string, unknown>; print: (result: unknown, output: Output) => void };

function parseAdmin(argv: string[]): AdminCommand | undefined {
  const [group, action, name, ...extra] = argv;
  if (group === 'tokens' && action === 'create' && name && (extra.length === 0 || (extra.length === 1 && extra[0] === '--live-view'))) {
    const liveView = extra[0] === '--live-view';
    return { key: 'tokens.create', args: { name, ...(liveView && { liveView: true }) }, print: (result, output) => output.out((result as { token: string }).token) };
  }
  if (group === 'tokens' && action === 'list' && name === undefined) {
    return {
      key: 'tokens.list',
      args: {},
      print: (result, output) => {
        for (const client of result as Array<{ name: string; createdAt: string }>) output.out(`${client.name}\t${client.createdAt}`);
      },
    };
  }
  if (group === 'tokens' && action === 'revoke' && name && extra.length === 0) {
    return { key: 'tokens.revoke', args: { name }, print: (_result, output) => output.out(`revoked ${name}`) };
  }
  if (group === 'tokens' && action === 'notes' && name && extra.length === 1 && (extra[0] === 'allow' || extra[0] === 'deny')) {
    return { key: 'tokens.notes', args: { name, allowed: extra[0] === 'allow' }, print: (_result, output) => output.out(`${name}: profile notes ${extra[0] === 'allow' ? 'allowed' : 'denied'}`) };
  }
  if (group === 'tokens' && action === 'sessions' && name && extra.length === 1 && (extra[0] === 'allow' || extra[0] === 'deny')) {
    return { key: 'tokens.sessions', args: { name, allowed: extra[0] === 'allow' }, print: (_result, output) => output.out(`${name}: session management ${extra[0] === 'allow' ? 'allowed' : 'denied'}`) };
  }
  if (group === 'tokens' && action === 'loopback' && name && extra.length === 1 && (extra[0] === 'allow' || extra[0] === 'deny')) {
    return { key: 'tokens.loopback', args: { name, allowed: extra[0] === 'allow' }, print: (_result, output) => output.out(`${name}: loopback access ${extra[0] === 'allow' ? 'allowed' : 'denied'}`) };
  }
  if (group === 'tokens' && action === 'stateless' && name && extra.length === 1 && (extra[0] === 'allow' || extra[0] === 'deny')) {
    return { key: 'tokens.stateless', args: { name, allowed: extra[0] === 'allow' }, print: (_result, output) => output.out(`${name}: stateless mode ${extra[0] === 'allow' ? 'allowed' : 'denied'}`) };
  }
  if (group === 'tokens' && action === 'cdp' && name && extra.length === 1 && (extra[0] === 'allow' || extra[0] === 'deny')) {
    return { key: 'tokens.cdp', args: { name, allowed: extra[0] === 'allow' }, print: (_result, output) => output.out(`${name}: cdp access ${extra[0] === 'allow' ? 'allowed' : 'denied'}`) };
  }
  if (group === 'tokens' && action === 'skip-recording' && name && extra.length === 1 && (extra[0] === 'allow' || extra[0] === 'deny')) {
    return { key: 'tokens.skip_recording', args: { name, allowed: extra[0] === 'allow' }, print: (_result, output) => output.out(`${name}: skip recording ${extra[0] === 'allow' ? 'allowed' : 'denied'}`) };
  }
  if (group === 'tokens' && action === 'live-view' && name && extra.length === 1 && (extra[0] === 'allow' || extra[0] === 'deny')) {
    return { key: 'tokens.live_view', args: { name, allowed: extra[0] === 'allow' }, print: (_result, output) => output.out(`${name}: live view ${extra[0] === 'allow' ? 'allowed' : 'denied'}`) };
  }
  if (group === 'tokens' && action === 'takeover' && name && extra.length === 1 && (extra[0] === 'allow' || extra[0] === 'deny')) {
    return { key: 'tokens.takeover', args: { name, allowed: extra[0] === 'allow' }, print: (_result, output) => output.out(`${name}: takeover ${extra[0] === 'allow' ? 'allowed' : 'denied'}`) };
  }
  if (group === 'profiles' && action === 'move' && name && extra.length === 1 && extra[0]) {
    return {
      key: 'profiles.move',
      args: { name, provider: extra[0] },
      print: (result, output) => {
        const moved = result as { name: string; provider: string };
        output.out(`moved ${moved.name} to ${moved.provider}`);
      },
    };
  }
  if (group === 'sessions' && action === 'list' && name === undefined) {
    return {
      key: 'sessions.list',
      args: {},
      print: (result, output) => {
        for (const session of result as Array<{ id: string; client: string; purpose: string; provider: string; source: string; state: string; idle_seconds: number }>) {
          output.out(`${session.id}\t${session.client}\t${session.purpose}\t${session.provider}\t${session.source}\t${session.state}\t${session.idle_seconds}s`);
        }
      },
    };
  }
  if (group === 'sessions' && action === 'close' && name && (extra.length === 0 || (extra.length === 1 && extra[0] === '--force'))) {
    const force = extra[0] === '--force';
    return {
      key: 'sessions.close',
      args: { id: name, ...(force && { force: true }) },
      print: (result, output) => output.out(`closed ${(result as { closed: string }).closed}`),
    };
  }
  if (group === 'sessions' && action === 'check' && name === undefined) {
    return {
      key: 'sessions.check',
      args: {},
      print: (result, output) => output.out(`opened and closed ${(result as { session: string; browser: string }).browser}`),
    };
  }
  return undefined;
}

async function admin(argv: string[], environment: Record<string, string | undefined>, output: Output, dependencies: Dependencies): Promise<number> {
  if (argv.length === 1 && argv[0] === 'telemetry-probe') return await probe(loadAdminConfig(environment), output, dependencies);
  const command = parseAdmin(argv);
  if (!command) {
    output.err(USAGE);
    return 2;
  }
  const config = loadAdminConfig(environment);
  const telemetry = dependencies.startTelemetry(config.telemetry, 'browserctl-admin');
  try {
    const result = await inSpan('browserctl.admin.command', { 'browserctl.admin.command': command.key }, () =>
      adminRequest(config.stateDirectory, command.key, command.args),
    );
    command.print(result, output);
    return 0;
  } catch (error) {
    output.err(`browserctl: ${publicMessage(error)}`);
    return error instanceof BrowserctlError && error.errorClass === 'invalid_request' ? 2 : 1;
  } finally {
    await telemetry.shutdown();
  }
}

/** Emit one qualification span, metric point, and log record, so a collector registration can be verified. */
async function probe(config: AdminConfig, output: Output, dependencies: Dependencies): Promise<number> {
  const telemetry = dependencies.startTelemetry(config.telemetry, 'browserctl-admin');
  const id = randomUUID();
  await inSpan('browserctl.qualification', { 'browserctl.session.id': id }, async () => {
    instrument().qualification.add(1);
    logs.getLogger('browserctl').emit({ body: 'browserctl.qualification', severityNumber: SeverityNumber.INFO, attributes: { 'browserctl.session.id': id } });
  });
  await telemetry.shutdown();
  output.out(`probe ${id}`);
  return 0;
}
