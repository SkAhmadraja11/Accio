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
  groqApiKey: string;
  llmTimeoutMs: number;
  nodeEnv: string;
}

export function loadConfig(): Config {
  const provider = process.env.LLM_PROVIDER?.toLowerCase() === 'groq' ? 'groq' : 'gemini';
  return {
    port: Number(process.env.PORT || 3000),
    databaseUrl:
      process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/krikbuzz',
    jwtSecret: process.env.JWT_SECRET || 'dev-only-insecure-secret-change-in-production',
    adminEmail: process.env.ADMIN_EMAIL || 'admin@krikbuzz.local',
    adminPassword: process.env.ADMIN_PASSWORD || 'ChangeMeAdmin123!',
    adminName: process.env.ADMIN_NAME || 'Admin',
    llmProvider: provider,
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    groqApiKey: process.env.GROQ_API_KEY || '',
    llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS || 6000),
    nodeEnv: process.env.NODE_ENV || 'development',
  };
}

export const config = loadConfig();
