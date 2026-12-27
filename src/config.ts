import 'dotenv/config';

export interface Config {
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  adminEmail: string;
  adminPassword: string;
  adminName: string;
  llmProvider: 'gemini' | 'groq';
  geminiApiKey: string;
  geminiModel: string;
  groqApiKey: string;
  groqModel: string;
  llmTimeoutMs: number;
  llmMinIntervalMs: number;
  simIntervalMs: number;
  simOversPerInnings: number;
  enableSimulator: boolean;
  redisUrl: string;
  vapidPublicKey: string;
  vapidPrivateKey: string;
  vapidSubject: string;
  nodeEnv: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  const databaseUrl =
    env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/krikbuzz';
  if (!/^postgres(ql)?:\/\//i.test(databaseUrl)) {
    throw new Error('DATABASE_URL must start with postgres:// or postgresql://');
  }

  const nodeEnv = env.NODE_ENV || 'development';
  const jwtSecret = env.JWT_SECRET || (nodeEnv === 'production' ? '' : 'dev-only-insecure-secret-change-in-production');
  if (!jwtSecret || (nodeEnv === 'production' && jwtSecret.length < 16)) {
    throw new Error('JWT_SECRET must be set (min 16 chars in production)');
  }

  const provider = env.LLM_PROVIDER?.toLowerCase() === 'groq' ? 'groq' : 'gemini';
  const simIntervalMs = Number(env.SIM_INTERVAL_MS || 2000);
  if (!Number.isFinite(simIntervalMs) || simIntervalMs < 20) {
    throw new Error(`Invalid SIM_INTERVAL_MS: ${env.SIM_INTERVAL_MS}`);
  }

  const simOversPerInnings = Number(env.SIM_OVERS_PER_INNINGS || 20);
  if (!Number.isInteger(simOversPerInnings) || simOversPerInnings < 1 || simOversPerInnings > 50) {
    throw new Error(`Invalid SIM_OVERS_PER_INNINGS: ${env.SIM_OVERS_PER_INNINGS}`);
  }

  return {
    port,
    databaseUrl,
    jwtSecret,
    adminEmail: env.ADMIN_EMAIL || 'admin@krikbuzz.local',
    adminPassword: env.ADMIN_PASSWORD || 'ChangeMeAdmin123!',
    adminName: env.ADMIN_NAME || 'Admin',
    llmProvider: provider,
    geminiApiKey: env.GEMINI_API_KEY || '',
    geminiModel: env.GEMINI_MODEL || 'gemini-2.0-flash',
    groqApiKey: env.GROQ_API_KEY || '',
    groqModel: env.GROQ_MODEL || 'llama-3.1-8b-instant',
    llmTimeoutMs: Number(env.LLM_TIMEOUT_MS || 6000),
    llmMinIntervalMs: Number(env.LLM_MIN_INTERVAL_MS || 250),
    simIntervalMs,
    simOversPerInnings,
    enableSimulator: env.ENABLE_SIMULATOR !== 'false',
    redisUrl: env.REDIS_URL || '',
    vapidPublicKey: env.VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: env.VAPID_PRIVATE_KEY || '',
    vapidSubject: env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.local',
    nodeEnv,
  };
}

export const config = loadConfig();
