import { FOOTER_COMPANY, SUPPORT_CONTACTS, channelHref, telHref } from "@/lib/support";

// App footer: copyright line plus clickable support contacts (call, WhatsApp, Viber).
// Used by both the logged-in shell and the login page.
export default function SupportFooter() {
  return (
    <footer className="appFooter">
      <div data-testid="footer-company">© {new Date().getFullYear()} {FOOTER_COMPANY}{FOOTER_COMPANY.endsWith(".") ? "" : "."} All rights reserved.</div>
      <div className="footerSupport">
        Support:{" "}
        {SUPPORT_CONTACTS.map((c, i) => (
          <span key={c.number} className="footerContact">
            {i > 0 && <span aria-hidden="true"> · </span>}
            <a href={telHref(c.number)} title={`Call ${c.number}`}>{c.number}</a>
            {" — "}
            {c.channels.map((ch, j) => (
              <span key={ch}>
                {j > 0 && " | "}
                <a href={channelHref(ch, c.number)} target={ch === "WhatsApp" ? "_blank" : undefined} rel="noreferrer" title={`${ch} ${c.number}`}>
                  {ch}
                </a>
              </span>
            ))}
          </span>
        ))}
      </div>
    </footer>
  );
}
