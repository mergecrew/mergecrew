import { RequestMethod, type MiddlewareConsumer } from '@nestjs/common';
// body-parser 1.x directly: it is exactly what express 4's `express.json()` /
// `express.raw()` wrapped. Express 5 (Nest's own) bundles body-parser 2, which
// no longer sets `req.body` to `{}` for requests without a body.
import bodyParser from 'body-parser';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export const WEBHOOK_ROUTES = 'v1/webhooks/*path';

/**
 * A body-parser failure (malformed JSON, a body over the limit, an
 * unsupported content encoding or charset), passed on with its 4xx
 * `status`, `expose` flag and `type` intact. Nest rewrites a parser's
 * `SyntaxError` into a bare BadRequestException, which drops the `type`
 * and makes malformed JSON look like any other 400; carrying it as this
 * error lets AllExceptionsFilter answer every parser failure the same way.
 */
export class BodyParserError extends Error {
  readonly status: number;
  readonly expose: boolean;
  readonly type?: string;
  constructor(err: {
    message?: unknown;
    status?: unknown;
    statusCode?: unknown;
    expose?: unknown;
    type?: unknown;
  }) {
    super(typeof err.message === 'string' ? err.message : 'bad request');
    this.name = 'BodyParserError';
    const status = typeof err.status === 'number' ? err.status : err.statusCode;
    this.status = typeof status === 'number' ? status : 400;
    this.expose = err.expose === true;
    this.type = typeof err.type === 'string' ? err.type : undefined;
  }
}

function reportingClientErrors(parser: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) =>
    parser(req, res, (err?: unknown) => {
      if (err && typeof err === 'object' && (err as { expose?: unknown }).expose === true) {
        next(new BodyParserError(err as ConstructorParameters<typeof BodyParserError>[0]));
        return;
      }
      next(err);
    });
}

/**
 * Body parsing. Webhook routes (every method) get the untouched raw body
 * as a Buffer so providers' HMAC signatures can be verified over the
 * exact bytes; everything else gets the JSON parser. The exclusion must
 * cover RequestMethod.ALL — excluding only GET let the JSON parser eat
 * POST bodies, so no `application/json` webhook could ever verify.
 */
export function applyBodyParsers(consumer: MiddlewareConsumer): void {
  consumer
    .apply(reportingClientErrors(bodyParser.json({ limit: '5mb' }) as RequestHandler))
    .exclude({ path: WEBHOOK_ROUTES, method: RequestMethod.ALL })
    .forRoutes('*');
  consumer
    .apply(
      reportingClientErrors(bodyParser.raw({ type: () => true, limit: '5mb' }) as RequestHandler),
    )
    .forRoutes({ path: WEBHOOK_ROUTES, method: RequestMethod.ALL });
}
