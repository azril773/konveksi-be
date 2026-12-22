export interface AppConfig {
  host: string;
  port: number;
  databaseUrl: string;
  frontendOrigin: string;
  sessionTtlHours: number;
  isProduction: boolean;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    host: env.HOST || '127.0.0.1',
    port: positiveInteger(env.PORT, 8000, 'PORT'),
    databaseUrl:
      env.DATABASE_URL ||
      'postgres://loufie:loufie@127.0.0.1:5433/loufie_collection',
    frontendOrigin: env.FRONTEND_ORIGIN || 'http://localhost:5173',
    sessionTtlHours: positiveInteger(
      env.SESSION_TTL_HOURS,
      12,
      'SESSION_TTL_HOURS'
    ),
    isProduction: env.NODE_ENV === 'production',
  };
}
