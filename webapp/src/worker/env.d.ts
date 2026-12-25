export interface MusicAgentEnv {
  DB: D1Database;
  GEMINI_API_KEY: string;
  SESSION_SECRET?: string;
  INITIAL_ADMIN_SETUP_TOKEN?: string;
  RUNNER_SECRET?: string;
  LOCAL_RUNNER?: Fetcher;
  LOCAL_RUNNER_URL?: string;
  ASSETS?: Fetcher;
}
