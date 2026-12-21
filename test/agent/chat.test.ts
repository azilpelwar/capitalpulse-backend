import { Writable } from 'node:stream';
import type { APIGatewayProxyEvent, Context } from 'aws-lambda';
import { installFakeAwsLambda } from './awslambda-mock';

function createFakeResponseStream(): {
  stream: Writable;
  getOutput: () => string;
} {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      callback();
    },
  });
  return {
    stream,
    getOutput: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function makeEvent(
  overrides: Partial<APIGatewayProxyEvent> & {
    authorizer?: Record<string, string>;
    bodyObj?: unknown;
  } = {},
): APIGatewayProxyEvent {
  const { authorizer, bodyObj, ...rest } = overrides;
  const body =
    rest.body !== undefined
      ? rest.body
      : JSON.stringify(bodyObj ?? { message: 'hello from the client' });

  return {
    body,
    headers: {},
    multiValueHeaders: {},
    httpMethod: 'POST',
    isBase64Encoded: false,
    path: '/chat',
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: '/chat',
    requestContext: {
      accountId: '123',
      apiId: 'api',
      authorizer: authorizer ?? { userId: 'user_test_123' },
      protocol: 'HTTP/1.1',
      httpMethod: 'POST',
      identity: {
        accessKey: null,
        accountId: null,
        apiKey: null,
        apiKeyId: null,
        caller: null,
        clientCert: null,
        cognitoAuthenticationProvider: null,
        cognitoAuthenticationType: null,
        cognitoIdentityId: null,
        cognitoIdentityPoolId: null,
        principalOrgId: null,
        sourceIp: '127.0.0.1',
        user: null,
        userAgent: 'jest',
        userArn: null,
      },
      path: '/chat',
      stage: 'dev',
      requestId: 'req-test-1',
      requestTimeEpoch: Date.now(),
      resourceId: 'res',
      resourcePath: '/chat',
    },
    ...rest,
  } as APIGatewayProxyEvent;
}

function makeContext(): Context {
  return {
    awsRequestId: 'aws-req-1',
    callbackWaitsForEmptyEventLoop: true,
    functionName: 'chat',
    functionVersion: '$LATEST',
    invokedFunctionArn: 'arn:aws:lambda:us-east-1:123:function:chat',
    memoryLimitInMB: '512',
    logGroupName: '/aws/lambda/chat',
    logStreamName: 'stream',
    getRemainingTimeInMillis: () => 30_000,
    done: () => undefined,
    fail: () => undefined,
    succeed: () => undefined,
  };
}

describe('handleChatStream pre-stream validation', () => {
  let getLastMeta: () =>
    | { statusCode: number; headers?: Record<string, string>; chunks: Buffer[] }
    | undefined;
  let handleChatStream: typeof import('../../src/agent/handlers/chat').handleChatStream;

  beforeEach(() => {
    jest.resetModules();
    const fake = installFakeAwsLambda();
    getLastMeta = fake.getLastMeta;
    const mod = require('../../src/agent/handlers/chat') as typeof import('../../src/agent/handlers/chat');
    handleChatStream = mod.handleChatStream;
  });

  it('does not wait for idle DB sockets before ending the invocation', async () => {
    const { stream } = createFakeResponseStream();
    const context = makeContext();
    await handleChatStream(makeEvent({ authorizer: {} }), stream, context);
    expect(context.callbackWaitsForEmptyEventLoop).toBe(false);
  });

  it('returns 401 JSON when authorizer userId is missing', async () => {
    const { stream, getOutput } = createFakeResponseStream();
    const event = makeEvent({ authorizer: {} });
    await handleChatStream(event, stream, makeContext());

    const meta = getLastMeta();
    expect(meta?.statusCode).toBe(401);
    expect(meta?.headers?.['Content-Type']).toBe('application/json');
    const body = JSON.parse(getOutput()) as {
      error: { code: string };
      requestId: string;
    };
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(body.requestId).toBe('req-test-1');
  });

  async function expectInvalidInput(bodyObj: unknown): Promise<void> {
    const { stream, getOutput } = createFakeResponseStream();
    await handleChatStream(makeEvent({ bodyObj }), stream, makeContext());

    const meta = getLastMeta();
    expect(meta?.statusCode).toBe(400);
    expect(meta?.headers?.['Content-Type']).toBe('application/json');

    const output = getOutput();
    expect(output).not.toMatch(/text_delta/);
    expect(output).not.toMatch(/\n\{/);

    const body = JSON.parse(output) as {
      error: { code: string; message: string };
      requestId: string;
    };
    expect(body).toEqual({
      error: {
        code: 'INVALID_INPUT',
        message: expect.any(String),
      },
      requestId: 'req-test-1',
    });
    expect(body.error.message.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toMatch(/stack|Error:/i);
  }

  it('returns 400 JSON for empty message (no NDJSON)', async () => {
    await expectInvalidInput({ message: '' });
  });

  it('returns 400 JSON for whitespace-only message (no NDJSON)', async () => {
    await expectInvalidInput({ message: '   ' });
    await expectInvalidInput({ message: '\n\t' });
  });

  it('returns 400 JSON for message over 4000 chars (no NDJSON)', async () => {
    await expectInvalidInput({ message: 'x'.repeat(4001) });
  });

  it('returns 400 JSON for non-JSON body (no NDJSON)', async () => {
    const { stream, getOutput } = createFakeResponseStream();
    await handleChatStream(
      makeEvent({ body: '{not-json' }),
      stream,
      makeContext(),
    );
    const meta = getLastMeta();
    expect(meta?.statusCode).toBe(400);
    expect(meta?.headers?.['Content-Type']).toBe('application/json');
    const body = JSON.parse(getOutput()) as {
      error: { code: string };
      requestId: string;
    };
    expect(body.error.code).toBe('INVALID_INPUT');
    expect(body.requestId).toBe('req-test-1');
    expect(getOutput()).not.toMatch(/text_delta/);
  });
});
