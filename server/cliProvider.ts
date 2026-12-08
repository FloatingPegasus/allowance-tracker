import { query } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Provider, ResetOutcome, SignIn, Snapshot } from '../src/domain/private.ts';
import { codexSnapshot, claudeSnapshot, record } from './cliUsage.ts';
import { CodexClient } from './codexClient.ts';
import { parseGoUsage } from '../src/domain/opencode.ts';

export interface LoginAttempt {
  profile: string;
  info: SignIn;
  status: () => 'waiting' | 'complete' | 'failed';
  submit: (code: string) => void;
  close: () => void;
}
export interface ProviderService {
  start(provider: Provider): Promise<LoginAttempt>;
  usage(provider: Provider, profile: string | null, key?: string): Promise<Snapshot>;
  reset(profile: string, key: string): Promise<ResetOutcome>;
  removeProfile(profile: string): Promise<void>;
}

interface UsageConnection {
  ready: Promise<unknown>;
  read(): Promise<Snapshot>;
  close(): void | Promise<unknown>;
  isClosed(): boolean;
}

interface UsageWorker {
  connection?: UsageConnection;
  expiresAt: number;
  idleTimer?: NodeJS.Timeout;
  checking?: Promise<Snapshot>;
}

const idleLifetime = 7 * 60_000;
const maxLifetime = 30 * 60_000;
const maxWorkers = 3;

async function withDeadline<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Provider usage check timed out. Retry shortly.')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

export function createCliProvider(directory: string): ProviderService & { close(): Promise<void> } {
  let readers = 0;
  const waiting: (() => void)[] = [];
  const workers = new Map<string, UsageWorker>();
  let startup = Promise.resolve();
  let retiring = Promise.resolve();
  let closed = false;
  async function limited<T>(operation: () => Promise<T>): Promise<T> {
    if (readers >= 2) await new Promise<void>(resolve => waiting.push(resolve));
    else readers++;
    try { return await operation(); }
    finally { const next = waiting.shift(); if (next) next(); else readers--; }
  }
  const codexBinary = process.env.ALLOWANCE_CODEX_BINARY || resolve('node_modules/.bin/codex');
  const claudeBinary = process.env.ALLOWANCE_CLAUDE_BINARY || resolve('node_modules/.bin/claude');
  const profilePath = (id: string) => {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid provider profile.');
    return join(directory, 'profiles', id);
  };
  function environment(profile: string): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, TMPDIR: process.env.TMPDIR,
      CODEX_HOME: profile, CLAUDE_CONFIG_DIR: profile, BROWSER: '/usr/bin/true',
      CLAUDE_CODE_SAFE_MODE: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      CLAUDE_CODE_AUTO_CONNECT_IDE: '0', CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
      DISABLE_AUTOUPDATER: '1',
      ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined, OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined,
    };
  }
  async function client(profileId: string) {
    const path = profilePath(profileId);
    const client = new CodexClient(codexBinary, path, environment(path));
    try { await client.initialize(); return client; }
    catch (error) { await client.close(); throw error; }
  }
  async function readCodex(connection: CodexClient) {
    const [account, limits] = await Promise.all([
      connection.request('account/read', { refreshToken: false }),
      connection.request('account/rateLimits/read'),
    ]);
    return codexSnapshot(account, limits);
  }
  function parkIdleWorkers() {
    for (const [profile, worker] of workers) if (!worker.checking) releaseWorker(profile, worker);
    return retiring;
  }
  function usageConnection(provider: 'codex' | 'claude', path: string): UsageConnection {
    if (provider === 'codex') {
      const connection = new CodexClient(codexBinary, path, environment(path));
      return {
        ready: connection.initialize(),
        read: () => readCodex(connection),
        close: () => connection.close(),
        isClosed: () => connection.closed,
      };
    }
    const abort = new AbortController();
    const session = query({
      // Stream stays open for usage requests without sending model prompts.
      // oxlint-disable-next-line require-yield
      prompt: (async function* () { if (!abort.signal.aborted) await new Promise<void>(resolve => abort.signal.addEventListener('abort', () => resolve(), { once: true })); })(),
      options: {
        pathToClaudeCodeExecutable: claudeBinary, cwd: path, env: environment(path), abortController: abort,
        persistSession: false, settingSources: [], settings: { disableAllHooks: true },
        tools: [], allowedTools: [], permissionMode: 'dontAsk', mcpServers: {}, strictMcpConfig: true,
        stderr: () => {},
      },
    });
    const initialized = session.initializationResult();
    return {
      ready: initialized,
      async read() {
        const result = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
        return claudeSnapshot((await initialized).account, result);
      },
      close() { abort.abort(); return session.return(); },
      isClosed: () => abort.signal.aborted,
    };
  }
  function releaseWorker(profile: string, worker = workers.get(profile)) {
    if (!worker || workers.get(profile) !== worker) return retiring;
    workers.delete(profile);
    clearTimeout(worker.idleTimer);
    const closing = Promise.resolve(worker.connection?.close());
    retiring = Promise.allSettled([retiring, closing]).then(() => {});
    return retiring;
  }
  async function checkWorker(profile: string, worker: UsageWorker, initialized: Promise<UsageConnection>) {
    try {
      const connection = await initialized;
      if (workers.get(profile) !== worker) throw new Error('Usage check was cancelled.');
      return await withDeadline(connection.read(), 30_000);
    } catch (error) {
      releaseWorker(profile, worker);
      throw error;
    } finally {
      worker.checking = undefined;
      if (workers.get(profile) === worker) {
        workers.delete(profile);
        workers.set(profile, worker);
        worker.idleTimer = setTimeout(() => { void releaseWorker(profile, worker); }, Math.min(idleLifetime, worker.expiresAt - Date.now()));
        worker.idleTimer.unref();
      }
    }
  }
  function cliUsage(provider: 'codex' | 'claude', profile: string) {
    const path = profilePath(profile);
    let worker = workers.get(profile);
    if (worker?.checking) return worker.checking;
    if (worker && (worker.connection?.isClosed() || worker.expiresAt <= Date.now())) {
      releaseWorker(profile, worker);
      worker = undefined;
    }
    let initialized: Promise<UsageConnection>;
    if (!worker) {
      if (workers.size >= maxWorkers) {
        // Replace the newest idle entry so a dashboard-wide scan keeps some reuse.
        const idle = [...workers].findLast(([, candidate]) => !candidate.checking);
        if (!idle) throw new Error('Usage checks are busy. Retry shortly.');
        releaseWorker(...idle);
      }
      const newWorker: UsageWorker = { expiresAt: Date.now() + maxLifetime };
      workers.set(profile, newWorker);
      // Two simultaneous cold starts compete for CPU on the small VM.
      initialized = startup.then(async () => {
        await retiring;
        if (workers.get(profile) !== newWorker) throw new Error('Usage check was cancelled.');
        const connection = usageConnection(provider, path);
        newWorker.connection = connection;
        await withDeadline(connection.ready, 25_000);
        return connection;
      });
      startup = initialized.then(() => {}, () => {});
      worker = newWorker;
    } else {
      initialized = Promise.resolve(worker.connection!);
    }
    clearTimeout(worker.idleTimer);
    worker.checking = checkWorker(profile, worker, initialized);
    return worker.checking;
  }
  async function usage(provider: Provider, profile: string | null, key?: string): Promise<Snapshot> {
    if (closed) throw new Error('Allowance is restarting. Retry shortly.');
    if (provider !== 'opencode') {
      if (!profile) throw new Error('Connect this account first.');
      return cliUsage(provider, profile);
    }
    if (!key) throw new Error('Connect an OpenCode key first.');
    const response = await fetch('https://opencode.ai/zen/go/v1/usage', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000), redirect: 'error' });
    if (!response.ok) throw new Error('OpenCode usage could not refresh. Check the key and retry.');
    const reading = parseGoUsage(await response.json(), '');
    if (!reading || !reading.windows.length || reading.windows.some(w => w.usedPercent == null || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100)) throw new Error('OpenCode did not return valid usage.');
    return { email: null, identity: null, plan: 'Go', resetCredits: null, windows: reading.windows.map(w => ({ id: w.kind, label: w.kind === 'five_hour' ? '5-hour' : w.kind === 'weekly' ? 'Weekly' : 'Monthly', usedPercent: w.usedPercent ?? 0, resetsAt: w.resetsAt ?? null })) };
  }
  return {
    usage: (name, profile, key) => limited(() => usage(name, profile, key)),
    async start(provider) {
      if (provider === 'opencode') throw new Error('OpenCode uses an API key.');
      if (closed) throw new Error('Allowance is restarting. Retry shortly.');
      await parkIdleWorkers();
      const profile = randomUUID();
      const path = profilePath(profile);
      await mkdir(path, { recursive: true, mode: 0o700 });
      let status: 'waiting' | 'complete' | 'failed' = 'waiting';
      const expiresAt = Date.now() + 10 * 60_000;
      if (provider === 'codex') {
        await writeFile(join(path, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
        const connection = await client(profile);
        connection.onLogin = success => { status = success ? 'complete' : 'failed'; };
        connection.onClose = () => { if (status === 'waiting') status = 'failed'; };
        try {
          const result = record(await connection.request('account/login/start', { type: 'chatgptDeviceCode' }));
          if (typeof result.verificationUrl !== 'string' || new URL(result.verificationUrl).origin !== 'https://auth.openai.com' || typeof result.userCode !== 'string') throw new Error('Unexpected sign-in response.');
          return { profile, info: { url: result.verificationUrl, code: result.userCode, needsCode: false, expiresAt }, status: () => status, submit: () => {}, close: () => { void connection.close(); } };
        } catch { await connection.close(); await rm(path, { recursive: true, force: true }); throw new Error('Codex sign-in could not start. Enable device-code login in ChatGPT settings and retry.'); }
      }
      const child = spawn(claudeBinary, ['auth', 'login', '--claudeai'], { cwd: path, env: environment(path), stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => {});
      const close = () => {
        child.stdin.end(); child.kill('SIGTERM');
        const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 2000); timer.unref();
      };
      try {
        const url = await new Promise<string>((resolve, reject) => {
          let buffer = '';
          const timer = setTimeout(() => reject(new Error('Sign-in timed out.')), 30_000);
          const receive = (chunk: Buffer) => {
            buffer = (buffer + chunk.toString('utf8')).slice(-65_536);
            const match = buffer.match(/https:\/\/[^\s]+(?=\s)/);
            if (!match) return;
            const url = new URL(match[0]);
            if (!['https://claude.com', 'https://claude.ai'].includes(url.origin) || !url.pathname.endsWith('/oauth/authorize')) return;
            clearTimeout(timer); resolve(url.toString());
          };
          child.stdout.on('data', receive); child.stderr.on('data', receive);
          child.once('error', () => { clearTimeout(timer); status = 'failed'; reject(new Error('Claude could not start.')); });
          child.once('exit', code => { clearTimeout(timer); status = code === 0 ? 'complete' : 'failed'; reject(new Error('Sign-in ended.')); });
        });
        return { profile, info: { url, needsCode: true, expiresAt }, status: () => status,
          submit: code => { if (!code || code.length > 8192 || /[\r\n\0]/.test(code)) throw new Error('Paste the code shown by Claude.'); child.stdin.write(`${code}\n`); }, close };
      } catch { close(); await rm(path, { recursive: true, force: true }); throw new Error('Claude sign-in could not start. Retry shortly.'); }
    },
    async reset(profile, key) {
      await releaseWorker(profile);
      await parkIdleWorkers();
      const connection = await client(profile);
      try {
        const result = record(await connection.request('account/rateLimitResetCredit/consume', { idempotencyKey: key }));
        if (!['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'].includes(result.outcome as string)) throw new Error('Reset result unknown. Retry the same reset.');
        return result.outcome as ResetOutcome;
      } finally { await connection.close(); }
    },
    async removeProfile(profile) {
      await releaseWorker(profile);
      await rm(profilePath(profile), { recursive: true, force: true });
    },
    close() {
      closed = true;
      for (const profile of workers.keys()) releaseWorker(profile);
      return retiring;
    },
  };
}
