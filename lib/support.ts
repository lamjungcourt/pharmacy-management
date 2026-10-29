// Official software support contact — single source for the footer and the Support page.
// Static configuration: no database storage is needed for this information.

export const SUPPORT_COMPANY = "Garuda Communication & All IT Support Center";

export type SupportChannel = "WhatsApp" | "Viber";
export type SupportContact = { number: string; channels: SupportChannel[] };

export const SUPPORT_CONTACTS: SupportContact[] = [
  { number: "9705619060", channels: ["WhatsApp"] },
  { number: "9856045099", channels: ["WhatsApp", "Viber"] },
];

// Nepal mobile numbers; international format +977XXXXXXXXXX for app links.
const COUNTRY_CODE = "977";

export const telHref = (n: string) => `tel:+${COUNTRY_CODE}${n}`;
export const whatsappHref = (n: string) => `https://wa.me/${COUNTRY_CODE}${n}`;
// Viber needs the "+" URL-encoded; opens the Viber app (desktop or mobile) when installed.
export const viberHref = (n: string) => `viber://chat?number=%2B${COUNTRY_CODE}${n}`;

export const channelHref = (channel: SupportChannel, n: string) => (channel === "WhatsApp" ? whatsappHref(n) : viberHref(n));

/** e.g. "9856045099 — WhatsApp | Viber" */
export const contactLabel = (c: SupportContact) => `${c.number} — ${c.channels.join(" | ")}`;
