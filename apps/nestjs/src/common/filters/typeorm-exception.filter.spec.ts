import { ArgumentsHost, HttpStatus } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { TypeOrmExceptionFilter } from './typeorm-exception.filter';

describe('TypeOrmExceptionFilter', () => {
  let filter: TypeOrmExceptionFilter;
  let statusMock: jest.Mock;
  let jsonMock: jest.Mock;
  let host: ArgumentsHost;

  beforeEach(() => {
    filter = new TypeOrmExceptionFilter();
    jsonMock = jest.fn();
    statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusMock }),
      }),
    } as unknown as ArgumentsHost;
  });

  function makeError(opts: { code?: string; detail?: string; message?: string; driverError?: { code?: string; detail?: string } }) {
    const err = new QueryFailedError('SELECT 1', [], new Error(opts.message ?? 'db error')) as QueryFailedError & {
      code?: string;
      detail?: string;
      driverError?: { code?: string; detail?: string };
    };
    if (opts.code !== undefined) err.code = opts.code;
    if (opts.detail !== undefined) err.detail = opts.detail;
    if (opts.driverError !== undefined) {
      err.driverError = Object.assign(new Error(opts.message ?? 'driver error'), opts.driverError);
    }
    return err;
  }

  it('maps 23505 unique_violation to 409 Conflict with detail', () => {
    filter.catch(makeError({ code: '23505', detail: 'Key (email) already exists' }), host);

    expect(statusMock).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(jsonMock).toHaveBeenCalledWith({
      statusCode: HttpStatus.CONFLICT,
      message: 'Key (email) already exists',
      error: 'Conflict',
    });
  });

  it('reads code and detail from driverError when top-level fields are absent', () => {
    filter.catch(
      makeError({ driverError: { code: '23505', detail: 'Duplicate sign code' } }),
      host,
    );

    expect(statusMock).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(jsonMock).toHaveBeenCalledWith({
      statusCode: HttpStatus.CONFLICT,
      message: 'Duplicate sign code',
      error: 'Conflict',
    });
  });

  it.each([
    ['23503', 'Referenced row missing', 'Referenced row missing'],
    ['23503', undefined, 'Referenced record does not exist'],
    ['23502', 'Null value in column name', 'Null value in column name'],
    ['23502', undefined, 'Required field cannot be null'],
    ['22001', undefined, 'Input value exceeds maximum allowed length'],
    ['22003', undefined, 'Numeric value is out of acceptable range'],
    ['22007', undefined, 'Invalid date or timestamp format'],
    ['22008', undefined, 'Invalid date or timestamp format'],
    ['22P02', undefined, 'Invalid text representation for input data'],
    ['22012', undefined, 'Invalid data provided'],
    ['42601', undefined, 'Invalid request parameters'],
    [undefined, undefined, 'Invalid request parameters'],
  ])('maps PG code %s to 400 Bad Request (%s)', (code, detail, expectedMessage) => {
    filter.catch(makeError({ code, detail }), host);

    expect(statusMock).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(jsonMock).toHaveBeenCalledWith({
      statusCode: HttpStatus.BAD_REQUEST,
      message: expectedMessage,
      error: 'Bad Request',
    });
  });
});
