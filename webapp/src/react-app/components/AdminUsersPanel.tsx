import React, { useCallback, useEffect, useState } from "react";
import { createAdminUser, fetchAdminUsers, updateAdminUser, type AdminUser } from "../api/client";

interface Props { onClose: () => void; }

export default function AdminUsersPanel({ onClose }: Props) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"admin" | "user">("user");
  const [resetPasswords, setResetPasswords] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const result = await fetchAdminUsers();
    setUsers(result.users);
  }, []);

  useEffect(() => { refresh().catch((e) => setError(e instanceof Error ? e.message : String(e))); }, [refresh]);

  async function createAccount(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true); setError(null); setNotice(null);
    try {
      await createAdminUser({ username: username.trim(), display_name: displayName.trim() || username.trim(), password, role });
      setUsername(""); setDisplayName(""); setPassword(""); setRole("user");
      await refresh(); setNotice("Account created.");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }

  async function updateAccount(id: string, patch: { is_active?: boolean; role?: "admin" | "user"; password?: string }) {
    setError(null); setNotice(null);
    try {
      await updateAdminUser(id, patch);
      setResetPasswords((prev) => ({ ...prev, [id]: "" }));
      await refresh(); setNotice("Account updated.");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }

  return (
    <section className="card" style={{ margin: "16px 0", padding: 20 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div><h2 style={{ margin: 0 }}>Account Management</h2><p className="muted" style={{ margin: "4px 0 0" }}>Create accounts, reset passwords, and manage access.</p></div>
        <button type="button" className="btn secondary small" onClick={onClose}>Close</button>
      </div>
      {error && <div className="banner error" style={{ marginTop: 12 }}>{error}</div>}
      {notice && <div className="banner" style={{ marginTop: 12 }}>{notice}</div>}

      <form onSubmit={createAccount} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))", gap: 10, marginTop: 18, alignItems: "end" }}>
        <div><label className="field-label" htmlFor="new-account-username">Username</label><input id="new-account-username" className="input" style={{ width: "100%" }} value={username} onChange={(e) => setUsername(e.target.value)} required minLength={3} maxLength={32} /></div>
        <div><label className="field-label" htmlFor="new-account-name">Display Name</label><input id="new-account-name" className="input" style={{ width: "100%" }} value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={64} /></div>
        <div><label className="field-label" htmlFor="new-account-password">Initial Password</label><input id="new-account-password" type="password" className="input" style={{ width: "100%" }} value={password} onChange={(e) => setPassword(e.target.value)} minLength={12} maxLength={128} required autoComplete="new-password" /></div>
        <div><label className="field-label" htmlFor="new-account-role">Role</label><select id="new-account-role" className="input" style={{ width: "100%" }} value={role} onChange={(e) => setRole(e.target.value as "admin" | "user")}><option value="user">User</option><option value="admin">Administrator</option></select></div>
        <button className="btn" type="submit" disabled={loading}>{loading ? "Creating..." : "Create Account"}</button>
      </form>
      <div style={{ marginTop: 22, overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left" }}>
          <thead><tr><th style={{ padding: 8 }}>Account</th><th style={{ padding: 8 }}>Role</th><th style={{ padding: 8 }}>Status</th><th style={{ padding: 8 }}>Reset Password</th><th style={{ padding: 8 }}>Actions</th></tr></thead>
          <tbody>{users.map((user) => (
            <tr key={user.id} style={{ borderTop: "1px solid var(--border, #334155)" }}>
              <td style={{ padding: 8 }}><strong>{user.display_name}</strong><div className="muted" style={{ fontSize: 12 }}>@{user.username}</div></td>
              <td style={{ padding: 8 }}><select className="input" value={user.role} onChange={(e) => updateAccount(user.id, { role: e.target.value as "admin" | "user" })}><option value="user">User</option><option value="admin">Administrator</option></select></td>
              <td style={{ padding: 8 }}>{user.is_active ? "Active" : "Disabled"}</td>
              <td style={{ padding: 8 }}><input className="input" type="password" placeholder="New password" value={resetPasswords[user.id] || ""} onChange={(e) => setResetPasswords((prev) => ({ ...prev, [user.id]: e.target.value }))} minLength={12} maxLength={128} /></td>
              <td style={{ padding: 8, whiteSpace: "nowrap" }}>
                <button type="button" className="btn secondary small" disabled={(resetPasswords[user.id] || "").length < 12} onClick={() => updateAccount(user.id, { password: resetPasswords[user.id] })}>Reset</button>{" "}
                <button type="button" className="btn secondary small" onClick={() => updateAccount(user.id, { is_active: !user.is_active })}>{user.is_active ? "Disable" : "Enable"}</button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}
