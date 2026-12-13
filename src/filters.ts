import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { SignError } from './clients/sign';
import { DriveError } from './drive';
import { HttpError } from './sessions';

/**
 * The errors Nest has no name for (413, 415, 423, 507) and the apps we call: Drive saying no is Drive's status,
 * in our words, never its text or its address; Sign or Invoicerr refusing is a 502.
 */
@Catch(HttpException, HttpError, DriveError, SignError)
export class DocsExceptionFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors');

  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (err instanceof HttpException) {
      const body = err.getResponse();
      res
        .status(err.getStatus())
        .json(typeof body === 'string' ? { statusCode: err.getStatus(), message: body } : body);
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ statusCode: err.status, error: err.message, message: err.message });
      return;
    }
    if (err instanceof DriveError) {
      // 423 is "Drive is unavailable" (C-131): storage is mandatory, nothing opens or saves without it.
      const status = [403, 404, 413, 423, 507].includes(err.status) ? err.status : 502;
      res.status(status).json({
        statusCode: status,
        error: status === 423 ? 'drive-unavailable' : 'drive',
        message: 'Drive refused the request',
      });
      return;
    }
    this.log.error(err instanceof Error ? err.message : String(err));
    res.status(502).json({ statusCode: 502, error: 'upstream', message: 'Sign refused the request' });
  }
}
