"use client";
import { useEffect, useState } from "react";
import { LanguageProvider, LanguageSwitcher, useI18n } from "@/lib/i18n";

function LoginForm() {
  const { t } = useI18n();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // Read ?ended=1 after mounting (reading window during render breaks hydration).
  const [ended, setEnded] = useState(false);
  useEffect(() => setEnded(new URLSearchParams(window.location.search).has("ended")), []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Login failed");
        return;
      }
      const params = new URLSearchParams(window.location.search);
      // A new or reset account must choose its own password first; a Super Admin
      // works in the platform area (no pharmacy).
      // A suspended pharmacy's users can only open Subscription / Support (M3).
      const next = params.get("next");
      const dest = data.user?.mustChangePassword
        ? "/change-password"
        : data.user?.role === "SUPER_ADMIN"
          ? "/platform"
          : data.user?.pharmacySuspended
            ? "/subscription"
            : next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
      // Full page load: the server layout then applies password / subscription /
      // permission rules with the new session (no client-router redirect races).
      window.location.assign(dest);
      return;
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="loginPage">
      <form className="loginCard" onSubmit={submit}>
        <LanguageSwitcher />
        <div className="loginBrand">
          <span className="loginLogo">💊</span>
          <h1>{t("appTitle", "Pharmacy Management")}</h1>
          <p>{t("signIn")}</p>
        </div>
        <label>
          {t("username")}
          <input
            autoFocus
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="e.g. admin"
            autoComplete="username"
          />
        </label>
        <label>
          {t("password")}
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••"
            autoComplete="current-password"
          />
        </label>
        {!error && ended && (
          <p className="loginError">Your session ended (password or access changed). Please sign in again.</p>
        )}
        {error && <p className="loginError">{error}</p>}
        <button disabled={loading || !username || !password}>
          {loading ? t("signingIn") : t("loginButton")}
        </button>
        <p className="loginHint">Default admin: <b>admin</b> / <b>admin123</b> (change after first login)</p>
      </form>
    </div>
  );
}

export default function LoginPage() {
  return (
    <LanguageProvider>
      <LoginForm />
    </LanguageProvider>
  );
}
