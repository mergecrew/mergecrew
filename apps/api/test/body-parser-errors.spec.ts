/**
 * Body-parser failures (malformed JSON, oversized body, unsupported content
 * encoding or charset) are the client's fault: they must come back as
 * 400 / 413 / 415 in the API's error shape and be logged as a warning,
 * never as an unhandled 500.
 */
import 'reflect-metadata';
import { gzipSync } from 'node:zlib';
import {
  Body,
  Controller,
  MiddlewareConsumer,
  Module,
  NestModule,
  Post,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { applyBodyParsers } from '../src/common/body-parsers';
import { AllExceptionsFilter, clientHttpError } from '../src/common/filters/all-exceptions.filter';

@Controller('v1/echo')
class EchoController {
  @Post()
  echo(@Body() body: unknown) {
    return { body };
  }
}

@Module({ controllers: [EchoController] })
class ProbeModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    applyBodyParsers(consumer);
  }
}

describe('body-parser errors over HTTP', () => {
  let app: INestApplication;
  let base: string;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
    app = mod.createNestApplication({ bodyParser: false, logger: false });
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    error = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  const post = (body: string | Buffer, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });

  const expectLoggedAsWarning = (fragment: string) => {
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('[client-error]');
    expect(line).toContain(fragment);
    expect(line).not.toContain('[unhandled]');
  };

  it('still parses a well-formed JSON body', async () => {
    const r = await post('{"a":1}');
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ body: { a: 1 } });
    expect(warn).not.toHaveBeenCalled();
  });

  it('accepts a supported content encoding', async () => {
    const r = await post(gzipSync('{"a":2}'), { 'content-encoding': 'gzip' });
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ body: { a: 2 } });
  });

  it('malformed JSON is a 400', async () => {
    const r = await post('{"a":');
    expect(r.status).toBe(400);
    const body = await r.json();
    expect(body.error.code).toBe('BAD_REQUEST');
    expect(typeof body.error.message).toBe('string');
    expect(body.error.details).toEqual({ type: 'entity.parse.failed' });
    expectLoggedAsWarning('400 entity.parse.failed POST /v1/echo');
  });

  it('a body over the size limit is a 413', async () => {
    const big = JSON.stringify({ blob: 'x'.repeat(6 * 1024 * 1024) });
    const r = await post(big);
    expect(r.status).toBe(413);
    const body = await r.json();
    expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(body.error.details).toEqual({ type: 'entity.too.large' });
    expectLoggedAsWarning('413 entity.too.large');
  });

  it('an unsupported content encoding is a 415', async () => {
    const r = await post('{"a":1}', { 'content-encoding': 'x-unknown' });
    expect(r.status).toBe(415);
    const body = await r.json();
    expect(body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(body.error.message).toContain('x-unknown');
    expect(body.error.details).toEqual({ type: 'encoding.unsupported' });
    expectLoggedAsWarning('415 encoding.unsupported');
  });

  it('an unsupported charset is a 415', async () => {
    const r = await post('{"a":1}', { 'content-type': 'application/json; charset=x-unknown' });
    expect(r.status).toBe(415);
    expect((await r.json()).error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expectLoggedAsWarning('415 charset.unsupported');
  });
});

describe('clientHttpError', () => {
  it('recognises exposed 4xx http-errors', () => {
    expect(
      clientHttpError({ status: 413, expose: true, message: 'too big', type: 'entity.too.large' }),
    ).toEqual({
      status: 413,
      message: 'too big',
      type: 'entity.too.large',
    });
    expect(clientHttpError({ statusCode: 400, expose: true, message: 'bad' })).toEqual({
      status: 400,
      message: 'bad',
      type: undefined,
    });
  });

  it('leaves server faults and unexposed errors to the 500 path', () => {
    expect(clientHttpError(new Error('boom'))).toBeNull();
    expect(clientHttpError({ status: 500, expose: false, message: 'x' })).toBeNull();
    expect(clientHttpError({ status: 400, expose: false, message: 'internal detail' })).toBeNull();
    expect(clientHttpError({ status: '400', expose: true })).toBeNull();
    expect(clientHttpError(null)).toBeNull();
    expect(clientHttpError('400')).toBeNull();
  });
});
