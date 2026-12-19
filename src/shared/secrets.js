/**
 * Runtime secrets.
 *
 * Secrets are no longer passed to Lambda as plain environment variables
 * (anyone with Lambda read access could see them in the console). On Lambda
 * they are read once per cold start from SSM Parameter Store SecureString
 * parameters named `/capitalpulse/<stage>/<NAME>` and cached in memory.
 *
 * An environment variable with the same name always wins, so local runs,
 * tests and CI keep working from `.env` with no AWS call.
 *
 * Never log a value returned from here.
 */

const cache = new Map();
let ssmClient = null;

function onLambda(env = process.env) {
    return Boolean(env.AWS_LAMBDA_FUNCTION_NAME);
}

function parameterName(name, env = process.env) {
    const prefix = env.SECRETS_SSM_PREFIX || `/capitalpulse/${env.STAGE || 'dev'}`;
    return `${prefix.replace(/\/+$/, '')}/${name}`;
}

function getClient() {
    if (!ssmClient) {
        const { SSMClient } = require('@aws-sdk/client-ssm');
        ssmClient = new SSMClient({});
    }
    return ssmClient;
}

/** Fetch up to 10 parameters. Returns Map<secretName, value> for the ones found. */
async function fetchFromSsm(names) {
    const { GetParametersCommand } = require('@aws-sdk/client-ssm');
    const byParam = new Map(names.map((name) => [parameterName(name), name]));
    const found = new Map();
    const paramNames = [...byParam.keys()];
    for (let i = 0; i < paramNames.length; i += 10) {
        const out = await getClient().send(
            new GetParametersCommand({ Names: paramNames.slice(i, i + 10), WithDecryption: true }),
        );
        for (const p of out.Parameters || []) {
            const secretName = byParam.get(p.Name);
            if (secretName && typeof p.Value === 'string') found.set(secretName, p.Value);
        }
    }
    return found;
}

/**
 * Resolve secrets by name. Env var first; on Lambda, missing ones come from SSM.
 * Throws (naming only the missing keys) if a required secret is not found.
 *
 * @param {string[]} names required secret names
 * @param {{ optional?: string[] }} [options] names that may be absent
 * @returns {Promise<Record<string, string | undefined>>}
 */
async function getSecrets(names, options = {}) {
    const optional = options.optional || [];
    const all = [...new Set([...names, ...optional])];
    const result = {};
    const toFetch = [];

    for (const name of all) {
        const fromEnv = process.env[name];
        if (fromEnv != null && fromEnv !== '') {
            result[name] = fromEnv;
        } else if (cache.has(name)) {
            result[name] = cache.get(name);
        } else if (onLambda()) {
            toFetch.push(name);
        }
    }

    if (toFetch.length > 0) {
        const found = await fetchFromSsm(toFetch);
        for (const name of toFetch) {
            if (found.has(name)) {
                cache.set(name, found.get(name));
                result[name] = found.get(name);
            }
        }
    }

    const missing = names.filter((name) => result[name] == null || result[name] === '');
    if (missing.length > 0) {
        throw new Error(`Missing secrets: ${missing.join(', ')}`);
    }
    return result;
}

/** Resolve one required secret. */
async function getSecret(name) {
    const secrets = await getSecrets([name]);
    return secrets[name];
}

/**
 * Password option for `pg.Pool`. A string when the env var is set (local, CI);
 * on Lambda a function, so pg fetches the secret on first connect.
 * Off Lambda with no env var it keeps the old local default.
 */
function dbPassword(name = 'DB_PASSWORD', localDefault = 'postgres') {
    const fromEnv = process.env[name];
    if (fromEnv != null && fromEnv !== '') return fromEnv;
    if (!onLambda()) return localDefault;
    return () => getSecret(name);
}

/** Test helper. */
function _resetSecretsForTests(client = null) {
    cache.clear();
    ssmClient = client;
}

module.exports = {
    getSecret,
    getSecrets,
    dbPassword,
    parameterName,
    onLambda,
    _resetSecretsForTests,
};
