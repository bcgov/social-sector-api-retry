import { Logger } from '@nestjs/common';
import { HttpStatusCode, isAxiosError } from 'axios';
import { Queue, Worker } from 'bullmq';
import { chefsRetryWaitSeconds } from '../../common/constants/parameter-constants';

// Returns how long to block a queue for, or undefined if the CHEFS error should not block it
export function getChefsBlockSeconds(
  status: number | undefined,
  retryAfterHeader: unknown,
): number | undefined {
  if (status === HttpStatusCode.TooManyRequests) {
    return Number.parseInt(String(retryAfterHeader)) || chefsRetryWaitSeconds;
  }
  const unavailableStatuses: number[] = [
    HttpStatusCode.BadGateway,
    HttpStatusCode.ServiceUnavailable,
    HttpStatusCode.GatewayTimeout,
  ];
  if (!status || unavailableStatuses.includes(status)) {
    return chefsRetryWaitSeconds;
  }
  return undefined;
}

/**
 * Rate limits the queue (for all workers) while CHEFS is rate limiting or unavailable (connection
 * error, 502, 503, 504), returning the current job to the queue without consuming an attempt.
 * Does nothing for any other error.
 */
export async function blockQueueIfChefsUnavailable(
  error: unknown,
  queue: Queue,
  logger: Logger,
): Promise<void> {
  if (!isAxiosError(error)) {
    return;
  }
  // error.status is not always set; fall back to error.response.status
  const axiosStatus = error.status ?? error.response?.status;
  const retryAfterSeconds = getChefsBlockSeconds(
    axiosStatus,
    error.response?.headers?.[`retry-after`],
  );
  if (retryAfterSeconds) {
    logger.error(
      `CHEFS request failed (${axiosStatus ?? error.message}), blocking queue for ${retryAfterSeconds} seconds...`,
    );
    await queue.rateLimit(retryAfterSeconds * 1000);
    throw Worker.RateLimitError(); // return to queue without consuming an attempt
  }
}
