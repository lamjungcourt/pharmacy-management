"use client";
import { useI18n } from "@/lib/i18n";
import { SUPPORT_COMPANY, SUPPORT_CONTACTS, contactLabel, telHref, viberHref, whatsappHref } from "@/lib/support";

// Software support contacts — visible to every signed-in user (Admin and Cashier).
export default function SupportPage() {
  const { t } = useI18n();
  return (
    <section>
      <h1>{t("support", "Support")}</h1>
      <div className="panel supportPanel">
        <p className="muted" style={{ marginTop: 0 }}>For help with this pharmacy software, contact:</p>
        <h2 className="supportCompany">{SUPPORT_COMPANY}</h2>
        <div className="supportGrid">
          {SUPPORT_CONTACTS.map((c, i) => (
            <div className="supportCard" key={c.number}>
              <small>Contact {i + 1}</small>
              <a className="supportNumber" href={telHref(c.number)}>{c.number}</a>
              <p className="muted" style={{ margin: 0 }}>{contactLabel(c)}</p>
              <div className="supportActions">
                <a className="supportBtn call" href={telHref(c.number)}>📞 Call</a>
                {c.channels.includes("WhatsApp") && (
                  <a className="supportBtn whatsapp" href={whatsappHref(c.number)} target="_blank" rel="noreferrer">💬 WhatsApp</a>
                )}
                {c.channels.includes("Viber") && (
                  <a className="supportBtn viber" href={viberHref(c.number)}>📱 Viber</a>
                )}
              </div>
            </div>
          ))}
        </div>
        <p className="muted" style={{ marginBottom: 0 }}>
          Calling works from a phone (or a computer set up for calls). WhatsApp opens in the app or in WhatsApp Web; Viber opens the Viber app if it is installed.
        </p>
      </div>
    </section>
  );
}
