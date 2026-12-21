import { buildSystemPrompt } from '../../src/agent/loop/prompt';

describe('buildSystemPrompt currency rule', () => {
  it('makes the default currency setting win over saved preferences', () => {
    const prompt = buildSystemPrompt('USD', ['I prefer answers in INR.']);
    expect(prompt).toContain("The user's default currency setting is USD.");
    expect(prompt).toContain('unless the user names another currency in this message');
    expect(prompt).toContain('wins over any currency named in saved preferences');
    expect(prompt).not.toContain('Saved preferences may name a currency; follow that');
  });
});
