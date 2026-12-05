// Official support contact details (Garuda Communication & All IT Support Center).
import { describe, expect, it } from "vitest";
import { FOOTER_COMPANY, SUPPORT_COMPANY, SUPPORT_CONTACTS, contactLabel, telHref, viberHref, whatsappHref } from "@/lib/support";

describe("support contact details", () => {
  it("uses the exact company name", () => {
    expect(SUPPORT_COMPANY).toBe("Garuda Communication & All IT Support Center");
    // RC3: the footer shows the new company name; support details above are unchanged.
    expect(FOOTER_COMPANY).toBe("B. Link Technology Pvt. Ltd.");
  });

  it("lists both numbers with the right channels", () => {
    expect(SUPPORT_CONTACTS.map(contactLabel)).toEqual(["9705619060 — WhatsApp", "9856045099 — WhatsApp | Viber"]);
  });

  it("builds call, WhatsApp and Viber links", () => {
    expect(telHref("9705619060")).toBe("tel:+9779705619060");
    expect(telHref("9856045099")).toBe("tel:+9779856045099");
    expect(whatsappHref("9705619060")).toBe("https://wa.me/9779705619060");
    expect(whatsappHref("9856045099")).toBe("https://wa.me/9779856045099");
    expect(viberHref("9856045099")).toBe("viber://chat?number=%2B9779856045099");
    expect(SUPPORT_CONTACTS.find((c) => c.number === "9705619060")?.channels).not.toContain("Viber");
  });
});
