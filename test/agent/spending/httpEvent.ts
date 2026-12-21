/** API Gateway event builder shared by the handler tests added with the UI redesign. */
import type { APIGatewayProxyEvent } from 'aws-lambda';

export function httpEvent(args: {
  method: string;
  path: string;
  userId?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}): APIGatewayProxyEvent {
  return {
    body: args.rawBody ?? (args.body === undefined ? null : JSON.stringify(args.body)),
    headers: args.headers ?? {},
    multiValueHeaders: {},
    httpMethod: args.method,
    isBase64Encoded: false,
    path: args.path,
    pathParameters: null,
    queryStringParameters: args.query ?? null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: args.path,
    requestContext: {
      accountId: '123',
      apiId: 'api',
      authorizer: args.userId ? { userId: args.userId } : null,
      protocol: 'HTTP/1.1',
      httpMethod: args.method,
      identity: {} as APIGatewayProxyEvent['requestContext']['identity'],
      path: args.path,
      stage: 'dev',
      requestId: 'req-test',
      requestTimeEpoch: Date.now(),
      resourceId: 'res',
      resourcePath: args.path,
    },
  } as APIGatewayProxyEvent;
}

/** A DB that fails the test if any query reaches it. */
export const noDb = {
  query: async (): Promise<{ rows: unknown[] }> => {
    throw new Error('DB must not be called');
  },
};
