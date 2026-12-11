// Node socket error codes seen when the database cannot be reached
const connectionErrorCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  // Postgres: admin shutdown, crash shutdown, cannot connect now, too many connections
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);

const connectionErrorMessage =
  /connection terminated|timeout exceeded when trying to connect|not queryable|database system is (starting up|shutting down)|not connected/i;

const maxCauseDepth = 3;

/**
 * Whether an error means the database could not be reached (as opposed to a problem with
 * the query or data), looking through TypeORM's driverError and error causes.
 */
export function isDatabaseConnectionError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > maxCauseDepth) {
    return false;
  }
  const { code, message, driverError, cause } = error as {
    code?: unknown;
    message?: unknown;
    driverError?: unknown;
    cause?: unknown;
  };
  if (
    typeof code === 'string' &&
    (connectionErrorCodes.has(code) || code.startsWith('08')) // Postgres class 08: connection exception
  ) {
    return true;
  }
  if (typeof message === 'string' && connectionErrorMessage.test(message)) {
    return true;
  }
  return (
    isDatabaseConnectionError(driverError, depth + 1) ||
    isDatabaseConnectionError(cause, depth + 1)
  );
}
