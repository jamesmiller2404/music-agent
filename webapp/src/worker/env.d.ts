export interface MusicAgentEnv {
  DB: D1Database;
  GEMINI_API_KEY: string;
  APP_PASSWORD?: string;
  RUNNER_SECRET?: string;
  LOCAL_RUNNER?: Fetcher;
  LOCAL_RUNNER_URL?: string;
  ASSETS?: Fetcher;
}
