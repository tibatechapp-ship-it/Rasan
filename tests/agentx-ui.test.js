import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

describe('Stage B — Ask AI client contract', () => {
  it('ships the consent modal with a preview, reply area and remember toggle', () => {
    const html = read('web/index.html');
    expect(html).toContain('id="ask-ai-modal"');
    expect(html).toContain('id="ask-ai-consent"');
    expect(html).toContain('id="ask-ai-preview"');
    expect(html).toContain('id="ask-ai-reply"');
    expect(html).toContain('id="ask-ai-remember"');
    expect(html).toContain('id="ask-ai-send"');
    expect(html).toContain('id="ask-ai-cancel"');
    expect(html).toMatch(/aria-modal="true"/);
  });

  it('calls the consent endpoint before respond and never posts ciphertext', () => {
    const app = read('web/app.js');
    expect(app).toContain('/api/assistant/consent');
    // consent must be requested before the respond call
    expect(app.indexOf('/api/assistant/consent')).toBeLessThan(app.indexOf('/api/assistant/respond'));
    expect(app).not.toMatch(/assistant\/respond[\s\S]{0,200}ciphertext/);
    expect(app).toContain('consentToken');
  });

  it('only offers Ask AI in direct (dm) conversations', () => {
    const app = read('web/app.js');
    const idx = app.indexOf('askAiFor(m)');
    expect(idx).toBeGreaterThan(-1);
    expect(app.slice(Math.max(0, idx - 400), idx)).toMatch(/type === "dm"/);
  });

  it('localizes the flow in both Arabic and English', () => {
    const i18n = read('web/i18n.js');
    for (const key of ['askAi', 'askAiConsent', 'askAiSend', 'askAiReplyLabel', 'askAiDisabled']) {
      const hits = i18n.match(new RegExp(`\\b${key}:`, 'g')) || [];
      expect(hits.length, `key ${key}`).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps the feature flag off by default in the server mount', () => {
    const server = read('server/server.js');
    expect(server).toMatch(/createAgentXRouter\(\{[\s\S]*resolveAssistantScope/);
    // no hard-coded enabled: true on the real mount
    expect(server).not.toMatch(/createAgentXRouter\(\{[^}]*enabled: true/);
  });
});
