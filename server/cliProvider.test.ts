import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { CodexClient } from './codexClient';
import { createCliProvider } from './cliProvider';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('./codexClient', () => ({ CodexClient: vi.fn() }));

const makeCodex = (email: string, firstPercent: number) => {
  let usedPercent = firstPercent;
  return {
    closed: false,
    initialize: vi.fn(async () => {}),
    request: vi.fn(async (method: string) => method === 'account/read'
      ? { account: { type: 'chatgpt', email } }
      : { rateLimits: { primary: { usedPercent: usedPercent++ } } }),
    close: vi.fn(async () => {}),
  };
};

let provider: ReturnType<typeof createCliProvider>;
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  provider = createCliProvider('/synthetic-allowance');
});
afterEach(async () => {
  await provider.close();
  vi.useRealTimers();
});

it('reuses the CLI for fresh readings and isolates account profiles', async () => {
  const primary = randomUUID();
  const secondary = randomUUID();
  const first = makeCodex('first@example.test', 20);
  const second = makeCodex('second@example.test', 70);
  vi.mocked(CodexClient).mockImplementation(function () { return first as unknown as CodexClient; });
  expect((await provider.usage('codex', primary)).windows[0].usedPercent).toBe(20);
  expect((await provider.usage('codex', primary)).windows[0].usedPercent).toBe(21);
  expect(first.initialize).toHaveBeenCalledTimes(1);
  vi.mocked(CodexClient).mockImplementation(function () { return second as unknown as CodexClient; });
  expect((await provider.usage('codex', secondary)).email).toBe('second@example.test');
  expect((await provider.usage('codex', primary)).email).toBe('first@example.test');
  expect(CodexClient).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(7 * 60_000);
  expect(first.close).toHaveBeenCalledTimes(1);
  expect(second.close).toHaveBeenCalledTimes(1);
});

it('bounds retained CLIs and stops them on shutdown', async () => {
  const clients = Array.from({ length: 4 }, (_, index) => makeCodex('test@example.test', index));
  for (const client of clients) {
    vi.mocked(CodexClient).mockImplementation(function () { return client as unknown as CodexClient; });
    await provider.usage('codex', randomUUID());
  }
  expect(clients.filter(client => client.close.mock.calls.length)).toHaveLength(1);
  await provider.close();
  for (const client of clients) expect(client.close).toHaveBeenCalledTimes(1);
});

it('discards a failed Claude session so a retry starts a fresh one', async () => {
  const profile = randomUUID();
  const readUsage = vi.fn(async () => ({ rate_limits: { five_hour: { utilization: 30 } } }));
  const first = {
    initializationResult: vi.fn(async () => ({ account: { email: 'claude@example.test' } })),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: readUsage,
    return: vi.fn(async () => ({ done: true, value: undefined })),
  };
  const second = { ...first, return: vi.fn(async () => ({ done: true, value: undefined })) };
  vi.mocked(query).mockReturnValueOnce(first as unknown as ReturnType<typeof query>);
  vi.mocked(query).mockReturnValueOnce(second as unknown as ReturnType<typeof query>);
  await provider.usage('claude', profile);
  readUsage.mockRejectedValueOnce(new Error('Usage failed'));
  await expect(provider.usage('claude', profile)).rejects.toThrow('Usage failed');
  expect(first.return).toHaveBeenCalledTimes(1);
  expect((await provider.usage('claude', profile)).windows[0].usedPercent).toBe(30);
  expect(query).toHaveBeenCalledTimes(2);
});
