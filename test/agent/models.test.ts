import {
  ROLE_DEFAULTS,
  converseOptions,
  modelFor,
  modelKey,
  modelTraits,
  parseModelId,
  priceFor,
} from '../../src/agent/models';
import { costUsd } from '../../src/agent/loop/cost';

const ENV = ['CHAT_MODEL_ID', 'STATEMENT_MODEL_ID', 'SUMMARY_MODEL_ID', 'ROUTER_LIGHT_MODEL_ID', 'MODEL_PRICES_JSON'];

describe('model registry', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const name of ENV) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const name of ENV) {
      if (saved[name] == null) delete process.env[name];
      else process.env[name] = saved[name];
    }
    jest.restoreAllMocks();
  });

  it('reads family and version from every id shape', () => {
    expect(parseModelId('us.anthropic.claude-sonnet-5-6')).toEqual({ family: 'sonnet', major: 5, minor: 6 });
    expect(parseModelId('global.anthropic.claude-sonnet-5')).toEqual({ family: 'sonnet', major: 5, minor: null });
    expect(parseModelId('us.anthropic.claude-haiku-4-5-20251001-v1:0')).toEqual({ family: 'haiku', major: 4, minor: 5 });
    expect(parseModelId('claude-sonnet-6-20270301')).toEqual({ family: 'sonnet', major: 6, minor: null });
    expect(parseModelId('anthropic.claude-3-haiku-20240307-v1:0')).toEqual({ family: 'haiku', major: 3, minor: null });
    expect(parseModelId('anthropic.claude-3-5-sonnet-20241022-v2:0')).toEqual({ family: 'sonnet', major: 3, minor: 5 });
    expect(parseModelId('arn:aws:bedrock:us-east-1:1:inference-profile/us.anthropic.claude-sonnet-5-6')).toEqual({
      family: 'sonnet',
      major: 5,
      minor: 6,
    });
    expect(parseModelId('amazon.titan-embed-text-v2:0')).toBeNull();
    expect(modelKey('us.anthropic.claude-haiku-5-5')).toBe('haiku-5-5');
  });

  it('every feature uses Sonnet 5.6 by default and follows the chat model', () => {
    expect(modelFor('chat')).toBe('us.anthropic.claude-sonnet-5-6');
    expect(modelFor('statement')).toBe('us.anthropic.claude-sonnet-5-6');
    expect(modelFor('summary')).toBe('us.anthropic.claude-sonnet-5-6');
    process.env.CHAT_MODEL_ID = 'us.anthropic.claude-sonnet-7';
    expect(modelFor('chat')).toBe('us.anthropic.claude-sonnet-7');
    expect(modelFor('statement')).toBe('us.anthropic.claude-sonnet-7');
    expect(modelFor('summary')).toBe('us.anthropic.claude-sonnet-7');
    process.env.STATEMENT_MODEL_ID = 'us.anthropic.claude-opus-5-6';
    expect(modelFor('statement')).toBe('us.anthropic.claude-opus-5-6');
  });

  it('every default model has its own price entry', () => {
    for (const role of Object.values(ROLE_DEFAULTS)) {
      expect(modelKey(role.modelId)).not.toBeNull();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      priceFor(role.modelId);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    }
  });

  it('sends temperature and a forced tool choice only to Claude 4.x and older', () => {
    expect(modelTraits('us.anthropic.claude-sonnet-4-6')).toEqual({ sampling: true, forcedToolChoice: true, effort: false });
    expect(modelTraits('us.anthropic.claude-sonnet-5-6')).toEqual({ sampling: false, forcedToolChoice: false, effort: true });
    // A model this code has never seen gets the current request shape.
    expect(modelTraits('us.anthropic.claude-sonnet-9')).toEqual(modelTraits('us.anthropic.claude-sonnet-5-6'));
    expect(modelTraits('some.future-model-v1')).toEqual(modelTraits('us.anthropic.claude-sonnet-5-6'));

    expect(
      converseOptions({ modelId: 'us.anthropic.claude-sonnet-5-6', maxTokens: 100, temperature: 0.2, effort: 'medium' }),
    ).toEqual({
      inferenceConfig: { maxTokens: 100 },
      additionalModelRequestFields: { output_config: { effort: 'medium' } },
    });
    expect(
      converseOptions({ modelId: 'us.anthropic.claude-sonnet-4-6', maxTokens: 100, temperature: 0.2, effort: 'medium' }),
    ).toEqual({ inferenceConfig: { maxTokens: 100, temperature: 0.2 } });
  });

  it('charges an unpriced model at the highest known price of its family, never a cheaper one', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(costUsd('us.anthropic.claude-sonnet-9', 1_000_000, 1_000_000)).toBe(18);
    expect(costUsd('us.anthropic.claude-haiku-9', 1_000_000, 1_000_000)).toBe(6);
    expect(costUsd('some.future-model-v1', 1_000_000, 1_000_000)).toBe(24);
    expect(warn).toHaveBeenCalled();
  });

  it('MODEL_PRICES_JSON prices a new model with no code change', () => {
    process.env.MODEL_PRICES_JSON = JSON.stringify({ 'sonnet-9': { input: 1, output: 4 } });
    expect(costUsd('us.anthropic.claude-sonnet-9', 1_000_000, 1_000_000)).toBe(5);
    process.env.MODEL_PRICES_JSON = 'not json';
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(costUsd('us.anthropic.claude-sonnet-5-6', 1_000_000, 0)).toBe(2);
  });
});
