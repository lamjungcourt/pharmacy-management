"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useLanguage } from "@/lib/i18n";

export default function ChangePasswordPage() {
  const router = useRouter();
  const { t } = useLanguage();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [msg, setMsg] = useState("");
  const [ok, setOk] = useState(false);
  const [loading, setLoading] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setMsg("");
    setLoading(true);
    try {
      const r = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
      });
      const j = await r.json();
      if (!r.ok) {
        setMsg(j.error ?? "Could not change password");
        return;
      }
      setOk(true);
      setTimeout(() => {
        router.push("/");
        router.refresh();
      }, 900);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section>
      <h1>🔒 {t("changePasswordRequired")}</h1>
      <div className="panel">
        <p style={{ color: "#667085" }}>{t("changePasswordRequiredHint")}</p>
        <form className="grid" style={{ maxWidth: 420 }} onSubmit={submit}>
          <label>
            {t("currentPassword")}
            <input
              required
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              autoComplete="current-password"
            />
          </label>
          <label>
            {t("newPassword")}
            <input
              required
              type="password"
              minLength={6}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              autoComplete="new-password"
            />
          </label>
          <label>
            {t("confirmNewPassword")}
            <input
              required
              type="password"
              minLength={6}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              autoComplete="new-password"
            />
          </label>
          <button disabled={loading}>{loading ? t("changingPassword") : t("changePasswordBtn")}</button>
        </form>
        {ok && <p className="notice">✅ {t("passwordChangedRedirecting")}</p>}
        {msg && <p className="notice error">{msg}</p>}
      </div>
    </section>
  );
}
