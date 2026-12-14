import React, { useState } from "react";
import { loginWithPasscode } from "../api/client";

interface LoginScreenProps {
  misconfigured?: boolean;
  onSuccess: (userName: string) => void;
}

export default function LoginScreen({ misconfigured, onSuccess }: LoginScreenProps) {
  const [name, setName] = useState("");
  const [passcode, setPasscode] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !passcode.trim()) {
      setError("Please enter both your name and the invite passcode.");
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const res = await loginWithPasscode(name.trim(), passcode.trim());
      onSuccess(res.user_name);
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
          <span>Music Agent</span>
        </div>
        <p className="muted" style={{ textAlign: "center", marginTop: 0, marginBottom: 20 }}>
          Private family &amp; friends music library. Enter your name and invite passcode to continue.
        </p>

        {misconfigured && (
          <div className="banner warn">
            Host setup reminder: add the <strong>APP_PASSWORD</strong> secret in Cloudflare Worker settings to enable sign-in.
          </div>
        )}

        {error && <div className="banner error">{error}</div>}

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div>
            <label className="field-label" htmlFor="login-name">
              Your Name
            </label>
            <input
              id="login-name"
              className="input"
              style={{ width: "100%" }}
              placeholder="e.g. Sarah, Mike, Robert..."
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="name"
              autoFocus
            />
          </div>

          <div>
            <label className="field-label" htmlFor="login-passcode">
              Invite Passcode
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                id="login-passcode"
                type={showPass ? "text" : "password"}
                className="input"
                style={{ width: "100%", minWidth: 0 }}
                placeholder="Enter invite passcode"
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                autoComplete="current-password"
              />
              <button
                type="button"
                className="btn secondary small"
                onClick={() => setShowPass((v) => !v)}
                aria-label={showPass ? "Hide passcode" : "Show passcode"}
              >
                {showPass ? "Hide" : "Show"}
              </button>
            </div>
          </div>

          <button className="btn" type="submit" disabled={loading || misconfigured} style={{ justifyContent: "center", marginTop: 4 }}>
            {loading && <span className="spinner sm" />}
            {loading ? "Signing in..." : "Sign In"}
          </button>

          <div className="muted" style={{ textAlign: "center", fontSize: "0.78rem" }}>
            You&apos;ll stay signed in on this browser for 30 days.
          </div>
        </form>
      </div>
    </div>
  );
}
