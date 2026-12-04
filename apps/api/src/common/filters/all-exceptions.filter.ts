import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { MergecrewError } from '@mergecrew/domain';
import { ZodError } from 'zod';

/** Codes for the client errors the body parsers raise. */
const CLIENT_ERROR_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
};

/**
 * Errors raised by express's body parsers (malformed JSON, a body over the
 * size limit, an unsupported content encoding or charset) are `http-errors`
 * objects rather than Nest `HttpException`s: they carry a 4xx `status`, an
 * `expose` flag saying the message is safe to show, and a `type` such as
 * `entity.parse.failed`. They are the client's fault, so they map to their
 * own status instead of a 500.
 */
export function clientHttpError(
  exception: unknown,
): { status: number; message: string; type?: string } | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const e = exception as {
    status?: unknown;
    statusCode?: unknown;
    expose?: unknown;
    message?: unknown;
    type?: unknown;
  };
  const status = typeof e.status === 'number' ? e.status : e.statusCode;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 499)
    return null;
  if (e.expose !== true) return null;
  return {
    status,
    message: typeof e.message === 'string' && e.message ? e.message : 'bad request',
    type: typeof e.type === 'string' ? e.type : undefined,
  };
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const r = exception.getResponse();
      const objBody = typeof r === 'object' && r !== null ? (r as Record<string, unknown>) : null;
      // When a guard throws `new ForbiddenException({code, message})`, prefer
      // that explicit code over the generic class-derived one so the
      // frontend can distinguish e.g. MFA_REQUIRED_NOT_ENROLLED from the
      // catch-all FORBIDDEN.
      const explicitCode =
        objBody && typeof objBody.code === 'string' ? (objBody.code as string) : null;
      res.status(status).json({
        error: {
          code: explicitCode ?? exception.name.replace('Exception', '').toUpperCase(),
          message:
            typeof r === 'string' ? r : ((objBody?.message as string | undefined) ?? 'error'),
          details: objBody ?? undefined,
        },
      });
      return;
    }

    if (exception instanceof MergecrewError) {
      res.status(exception.httpStatus).json({
        error: {
          code: exception.code,
          message: exception.message,
          details: exception.details,
        },
      });
      return;
    }

    if (exception instanceof ZodError) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'invalid input',
          details: { issues: exception.issues },
        },
      });
      return;
    }

    const clientError = clientHttpError(exception);
    if (clientError) {
      // A bad request, not a server fault: one warn line, no stack.
      const req = safeRequest(host);
      console.warn(
        `[client-error] ${clientError.status} ${clientError.type ?? 'request'}` +
          (req ? ` ${req.method} ${req.path}` : '') +
          `: ${clientError.message}`,
      );
      res.status(clientError.status).json({
        error: {
          code: CLIENT_ERROR_CODES[clientError.status] ?? 'BAD_REQUEST',
          message: clientError.message,
          details: clientError.type ? { type: clientError.type } : undefined,
        },
      });
      return;
    }

    console.error('[unhandled]', exception);
    res.status(500).json({
      error: { code: 'INTERNAL', message: 'internal server error' },
    });
  }
}

function safeRequest(host: ArgumentsHost): Pick<Request, 'method' | 'path'> | null {
  try {
    const req = host.switchToHttp().getRequest<Request | undefined>();
    return req && typeof req.method === 'string' ? req : null;
  } catch {
    return null;
  }
}
