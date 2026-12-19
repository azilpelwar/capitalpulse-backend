/**
 * src/shared/secrets.js: env var wins, SSM is used only on Lambda, values are
 * cached, and a missing required secret fails closed without leaking values.
 */
const secrets = require('../../src/shared/secrets');

const KEYS = ['PLAID_SECRET', 'DB_PASSWORD', 'KITE_API_SECRET', 'AWS_LAMBDA_FUNCTION_NAME', 'STAGE', 'SECRETS_SSM_PREFIX'];
let saved;

function fakeSsm(values) {
  const send = jest.fn(async (command) => ({
    Parameters: command.input.Names.filter((n) => n in values).map((n) => ({ Name: n, Value: values[n] })),
  }));
  return { send };
}

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  secrets._resetSecretsForTests();
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  secrets._resetSecretsForTests();
});

test('an env var wins and SSM is not called', async () => {
  const ssm = fakeSsm({});
  secrets._resetSecretsForTests(ssm);
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'fn';
  process.env.PLAID_SECRET = 'from-env';
  await expect(secrets.getSecret('PLAID_SECRET')).resolves.toBe('from-env');
  expect(ssm.send).not.toHaveBeenCalled();
});

test('off Lambda, SSM is never called and a missing required secret throws', async () => {
  const ssm = fakeSsm({ '/capitalpulse/dev/PLAID_SECRET': 'x' });
  secrets._resetSecretsForTests(ssm);
  await expect(secrets.getSecret('PLAID_SECRET')).rejects.toThrow('Missing secrets: PLAID_SECRET');
  expect(ssm.send).not.toHaveBeenCalled();
});

test('on Lambda, reads /capitalpulse/<stage>/<NAME> with decryption and caches it', async () => {
  const ssm = fakeSsm({ '/capitalpulse/dev/PLAID_SECRET': 'from-ssm' });
  secrets._resetSecretsForTests(ssm);
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'fn';
  process.env.STAGE = 'dev';
  await expect(secrets.getSecret('PLAID_SECRET')).resolves.toBe('from-ssm');
  await expect(secrets.getSecret('PLAID_SECRET')).resolves.toBe('from-ssm');
  expect(ssm.send).toHaveBeenCalledTimes(1);
  const input = ssm.send.mock.calls[0][0].input;
  expect(input).toEqual({ Names: ['/capitalpulse/dev/PLAID_SECRET'], WithDecryption: true });
});

test('optional secrets may be absent; required ones may not', async () => {
  const ssm = fakeSsm({ '/capitalpulse/dev/DB_PASSWORD': 'pw' });
  secrets._resetSecretsForTests(ssm);
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'fn';
  const got = await secrets.getSecrets(['DB_PASSWORD'], { optional: ['KITE_API_SECRET'] });
  expect(got).toEqual({ DB_PASSWORD: 'pw' });
  await expect(secrets.getSecrets(['KITE_API_SECRET'])).rejects.toThrow('Missing secrets: KITE_API_SECRET');
});

test('dbPassword: string from env, local default off Lambda, lazy function on Lambda', async () => {
  expect(secrets.dbPassword('DB_PASSWORD')).toBe('postgres');
  process.env.DB_PASSWORD = 'local';
  expect(secrets.dbPassword('DB_PASSWORD')).toBe('local');
  delete process.env.DB_PASSWORD;

  const ssm = fakeSsm({ '/capitalpulse/dev/DB_PASSWORD': 'pw' });
  secrets._resetSecretsForTests(ssm);
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'fn';
  const lazy = secrets.dbPassword('DB_PASSWORD');
  expect(typeof lazy).toBe('function');
  await expect(lazy()).resolves.toBe('pw');
});

test('SECRETS_SSM_PREFIX overrides the default path', () => {
  process.env.SECRETS_SSM_PREFIX = '/custom/path/';
  expect(secrets.parameterName('X')).toBe('/custom/path/X');
});
