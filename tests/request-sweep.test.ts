/**
 * Lazy TTL sweep: runs at most once per MIN_GAP, coalesces concurrent callers,
 * and never propagates a failure into the read that triggered it.
 */
jest.mock('../services/transaction/src/requests/service', () => ({
  expirePendingRequests: jest.fn(),
  sweepExpiredUnitsInRequests: jest.fn(),
}));

import { expirePendingRequests, sweepExpiredUnitsInRequests } from '../services/transaction/src/requests/service';
import { sweepIfDue, _resetSweepThrottle } from '../services/transaction/src/requests/sweep';

const expire = expirePendingRequests as jest.Mock;
const sweep = sweepExpiredUnitsInRequests as jest.Mock;

beforeEach(() => {
  _resetSweepThrottle();
  expire.mockReset().mockResolvedValue({ expiredRequests: 0 });
  sweep.mockReset().mockResolvedValue({ deniedRequests: 0, expiredItems: 0 });
});

test('runs both sweeps on first call, then throttles', async () => {
  const t0 = new Date('2026-08-24T00:00:00Z');
  await sweepIfDue(t0);
  await sweepIfDue(new Date(t0.getTime() + 10_000));
  expect(expire).toHaveBeenCalledTimes(1);
  expect(sweep).toHaveBeenCalledTimes(1);
  await sweepIfDue(new Date(t0.getTime() + 61_000));
  expect(expire).toHaveBeenCalledTimes(2);
});

test('concurrent callers share one in-flight run', async () => {
  let release!: () => void;
  expire.mockImplementation(() => new Promise<void>((r) => { release = r; }));
  const a = sweepIfDue(new Date('2026-08-24T00:00:00Z'));
  const b = sweepIfDue(new Date('2026-08-24T00:00:05Z'));
  expect(a).toBe(b);
  release();
  await a;
  expect(expire).toHaveBeenCalledTimes(1);
});

test('a failing sweep is logged, not thrown', async () => {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  expire.mockRejectedValue(new Error('db down'));
  await expect(sweepIfDue(new Date())).resolves.toBeUndefined();
  expect(spy).toHaveBeenCalledWith(expect.stringContaining('TTL sweep failed'), 'db down');
  spy.mockRestore();
});
