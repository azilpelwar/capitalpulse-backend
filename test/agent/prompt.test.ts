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

describe('buildSystemPrompt product-help guardrails', () => {
  const prompt = buildSystemPrompt('CAD');

  it('allows CapitalPulse answers only from tool results', () => {
    expect(prompt).toContain('Answer these only from tool results in this conversation, never from general knowledge');
    expect(prompt).toContain("The help library doesn't list that, so as far as I know CapitalPulse doesn't have it.");
    expect(prompt).toContain('Do not suggest a screen, button or setting that no tool result mentions');
  });

  it('says an unsupported feature is unsupported, with no hedge and no wild goose chase', () => {
    expect(prompt).toContain('open with that as a plain fact');
    expect(prompt).toContain('never suggest checking a page to see if a feature is there');
    expect(prompt).not.toContain("so I can't confirm it");
  });

  it('names the live lookups, never asks for secrets and never promises features', () => {
    for (const tool of ['search_knowledge', 'get_supported_institutions', 'get_connection_status']) {
      expect(prompt).toContain(tool);
    }
    expect(prompt).toContain('Never ask for passwords, tokens, setup codes, PAN');
    expect(prompt).toContain('Never promise future features or dates.');
  });
});

describe('buildSystemPrompt card spending', () => {
  const prompt = buildSystemPrompt('CAD');

  it('sends spending questions to the spending tools and charts', () => {
    for (const name of ['get_spending', 'get_spending_trend', 'spending_by_category', 'spending_by_merchant', 'spending_trend']) {
      expect(prompt).toContain(name);
    }
    expect(prompt).toContain('card spending');
  });

  it('keeps explanations to what the data shows and never converts spending', () => {
    expect(prompt).toContain('Say only what the rows show; do not guess at reasons that are not in the data.');
    expect(prompt).toContain('Spending amounts are in the currency the tool returns and are never converted.');
    expect(prompt).toContain('including ones they made themselves');
  });
});
