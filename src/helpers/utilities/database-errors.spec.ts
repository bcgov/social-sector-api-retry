import { QueryFailedError } from 'typeorm';
import { isDatabaseConnectionError } from './database-errors';

describe('isDatabaseConnectionError', () => {
  it.each([
    [
      Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      }),
    ],
    [new Error('Connection terminated unexpectedly')],
    [new Error('timeout exceeded when trying to connect')],
    [Object.assign(new Error('shutdown'), { code: '57P01' })],
    [Object.assign(new Error('failure'), { code: '08006' })],
    [
      new QueryFailedError(
        'select 1',
        [],
        Object.assign(new Error('terminating connection'), { code: '57P01' }),
      ),
    ],
    [
      Object.assign(new Error('wrapper'), {
        cause: new Error('Connection terminated'),
      }),
    ],
  ])('should detect a database connection error', (error) => {
    expect(isDatabaseConnectionError(error)).toBe(true);
  });

  it.each([
    [new Error('some bug')],
    [
      new QueryFailedError(
        'insert',
        [],
        Object.assign(new Error('duplicate key'), { code: '23505' }),
      ),
    ],
    [undefined],
    ['string'],
  ])('should not flag other errors', (error) => {
    expect(isDatabaseConnectionError(error)).toBe(false);
  });
});
