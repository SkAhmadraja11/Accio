import { config } from './config.js';

export interface LlmOptions {
  prompt: string;
  system?: string;
  timeoutMs?: number;
  maxTokens?: number;
}

export interface LlmResult {
  text: string;
  provider: 'gemini' | 'groq';
}

let lastCallAt = 0;

export function hasLlmKey(): boolean {
  return config.llmProvider === 'groq' ? Boolean(config.groqApiKey) : Boolean(config.geminiApiKey);
}

export async function callLlm(opts: LlmOptions): Promise<LlmResult | null> {
  const timeoutMs = opts.timeoutMs ?? config.llmTimeoutMs;
  const provider = config.llmProvider;
  const apiKey = provider === 'groq' ? config.groqApiKey : config.geminiApiKey;
  if (!apiKey) return null;

  // Simple rate limiter so bursts fall back immediately instead of stalling.
  const now = Date.now();
  if (now - lastCallAt < config.llmMinIntervalMs) {
    return null;
  }
  lastCallAt = now;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (provider === 'gemini') {
      const model = encodeURIComponent(config.geminiModel);
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const body: Record<string, unknown> = {
        contents: [{ role: 'user', parts: [{ text: opts.prompt }] }],
        generationConfig: {
          maxOutputTokens: opts.maxTokens ?? 180,
          temperature: 0.2,
        },
      };
      if (opts.system) {
        body.systemInstruction = { parts: [{ text: opts.system }] };
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      return text ? { text, provider: 'gemini' } : null;
    }

    const messages: Array<{ role: string; content: string }> = [];
    if (opts.system) messages.push({ role: 'system', content: opts.system });
    messages.push({ role: 'user', content: opts.prompt });

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: config.groqModel,
        messages,
        max_tokens: opts.maxTokens ?? 180,
        temperature: 0.2,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content?.trim();
    return text ? { text, provider: 'groq' } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
