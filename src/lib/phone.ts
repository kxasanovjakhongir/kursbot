export interface NormalizedPhone {
  phone: string;
  isForeign: boolean;
}

/** Raqamni +998XXXXXXXXX ko'rinishiga keltiradi (TZ 5.2). Chet el raqami "xorijiy" deb belgilanadi. */
export function normalizePhone(raw: string): NormalizedPhone {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("998")) {
    return { phone: `+${digits}`, isForeign: false };
  }
  if (digits.length === 9) {
    return { phone: `+998${digits}`, isForeign: false };
  }
  return { phone: `+${digits}`, isForeign: true };
}

/**
 * Qo'lda yozilgan O'zbekiston raqami ("88 842 00 82", "+998 (90) 123-45-67") → +998XXXXXXXXX.
 * Raqamga o'xshamagan matn (savol, ism, "salom 90") — null: oddiy xabar sifatida ishlanadi.
 */
export function parseTypedPhone(text: string): string | null {
  const t = text.trim();
  if (!/^\+?[\d\s().-]{9,20}$/.test(t)) return null;
  const digits = t.replace(/\D/g, "");
  if (digits.length === 9) return `+998${digits}`;
  if (digits.length === 12 && digits.startsWith("998")) return `+${digits}`;
  return null;
}
