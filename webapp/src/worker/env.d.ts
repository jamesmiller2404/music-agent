export interface CloudflareAccessIdentity {
  email?: string;
  name?: string;
  id?: string;
}

export interface CloudflareAccessContext {
  getIdentity(): Promise<CloudflareAccessIdentity | null>;
}

export interface MusicAgentExecutionContext extends ExecutionContext {
  access?: CloudflareAccessContext;
}

export interface MusicAgentEnv {
  DB: D1Database;
  GEMINI_API_KEY: string;
  RUNNER_SECRET?: string;
  LOCAL_RUNNER?: Fetcher;
  LOCAL_RUNNER_URL?: string;
  ASSETS?: Fetcher;
}
