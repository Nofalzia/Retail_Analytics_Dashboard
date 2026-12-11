/**
 * Keep the public demo store read-only so visitors cannot alter its shared data.
 */

export const DEMO_STORE_ID = process.env.DEMO_STORE_ID
  || '00000000-0000-0000-0000-000000000010';

export const DEMO_READ_ONLY_MESSAGE =
  'This is a read-only demo. Sign up for your own store to upload data.';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function demoGuard(req, res, next) {
  if (MUTATING_METHODS.has(req.method) && req.user?.storeId === DEMO_STORE_ID) {
    return res.status(403).json({ error: DEMO_READ_ONLY_MESSAGE });
  }
  return next();
}
