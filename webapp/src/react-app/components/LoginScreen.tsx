import React, { useState } from "react";
import { bootstrapAdmin, loginWithPassword } from "../api/client";

interface LoginScreenProps {
  misconfigured?: boolean;
  setupRequired?: boolean;
  setupEnabled?: boolean;
  onSuccess: (userName: string, role: "admin" | "user") => void;
}

export default function LoginScreen({ misconfigured, setupRequired, setupEnabled, onSuccess }: LoginScreenProps) {
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const result = setupRequired
        ? await bootstrapAdmin({ token: setupToken, username: username.trim(), display_name: displayName.trim() || username.trim(), password })
        : await loginWithPassword(username.trim(), password);
      onSuccess(result.user_name, result.role);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-wrap">
      <div className="card login-card">
        <div className="brand" style={{ justifyContent: "center", fontSize: "1.35rem", marginBottom: 8 }}>
          <span className="brand-dot" />
          <span>YT Search Agent</span>
        </div>
        <p className="muted" style={{ textAlign: "center", marginTop: 0, marginBottom: 20 }}>
          {setupRequired ? "Create the first administrator account." : "Sign in with your account."}
        </p>

        {setupRequired && !setupEnabled && <div className="banner warn">Initial setup is not enabled. Configure INITIAL_ADMIN_SETUP_TOKEN and SESSION_SECRET in the Worker environment.</div>}
        {misconfigured && (
          <div className="banner warn">
            Server setup required: configure a SESSION_SECRET of at least 32 characters in the Worker environment.
          </div>
        )}
        {error && <div className="banner error">{error}</div>}

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {setupRequired && (
            <div>
              <label className="field-label" htmlFor="setup-token">Initial Setup Token</label>
              <input id="setup-token" className="input" style={{ width: "100%" }} type="password"
                value={setupToken} onChange={(e) => setSetupToken(e.target.value)} autoComplete="off" />
            </div>
          )}
          <div>
            <label className="field-label" htmlFor="login-username">Username</label>
            <input id="login-username" className="input" style={{ width: "100%" }}
              placeholder="Username" value={username} onChange={(e) => setUsername(e.target.value)}
              autoComplete="username" autoFocus />
          </div>
          {setupRequired && (
            <div>
              <label className="field-label" htmlFor="login-display-name">Display Name</label>
              <input id="login-display-name" className="input" style={{ width: "100%" }}
                placeholder="Name shown in the app" value={displayName} onChange={(e) => setDisplayName(e.target.value)}
                autoComplete="name" />
            </div>
          )}
          <div>
            <label className="field-label" htmlFor="login-password">Password</label>
            <div style={{ display: "flex", gap: 8 }}>
              <input id="login-password" type={showPassword ? "text" : "password"} className="input"
                style={{ width: "100%", minWidth: 0 }} placeholder={setupRequired ? "At least 12 characters" : "Password"}
                value={password} onChange={(e) => setPassword(e.target.value)}
                autoComplete={setupRequired ? "new-password" : "current-password"} />
              <button type="button" className="btn secondary small" onClick={() => setShowPassword((v) => !v)}>
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
          </div>
          <button className="btn" type="submit" disabled={loading || misconfigured || (setupRequired && !setupEnabled)}
            style={{ justifyContent: "center", marginTop: 4 }}>
            {loading && <span className="spinner sm" />}
            {loading ? "Please wait..." : setupRequired ? "Create Administrator" : "Sign In"}
          </button>
          {!setupRequired && <div className="muted" style={{ textAlign: "center", fontSize: "0.78rem" }}>
            You'll stay signed in on this browser for 30 days.
          </div>}
        </form>
      </div>
    </div>
  );
}
