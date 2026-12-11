import type { User } from "@prisma/client";
import { config } from "../config";
import { logger } from "../lib/logger";

/**
 * Funnel sayt (verda-funnel: 5 ta offer sahifasi + Meta Conversions API) bilan integratsiya.
 *
 * Saytdagi «Bepul videoni ko'rish» tugmasi t.me/<bot>?start=<token> ga olib keladi. Token = offer harfi + 11 ta
 * base62 belgi (masalan "qDi8ZpEjLq1c"). Bot tokendan qaysi saytdan kelganini aniqlab, mos kurs videosini ochadi
 * va funnel serverga voqealarni yuboradi: start, video, lead (raqam), purchase (to'lov) — server ularni Meta'ga
 * reklama klikiga bog'lab jo'natadi.
 *
 * FUNNEL_URL yoki FUNNEL_BOT_SECRET bo'sh bo'lsa so'rovlar yuborilmaydi (token baribir taniladi — kurs ochiladi).
 * Bot oqimini to'xtatmaydi: chaqiruvchi `void funnel...()` qiladi, xatolar faqat logga yoziladi.
 */

/** Funnel token: offer harfi (b/q/x/v/m) + 11 ta A-Za-z0-9 */
export const FUNNEL_TOKEN_RE = /^[bqxvm][A-Za-z0-9]{11}$/;

/**
 * Sayt (offer) → bot kursi, mavzusi bo'yicha (egasi tanlagan, 11.12.2026):
 * boshqaruv, vaqt («4 bosqichli tartib») → «1. Kompaniyani 4 bosqichda boshqarish»;
 * qoidalar, xodimlar (hisobot, blankalar), bonus (jarimasiz intizom) → «2. Kompaniyani ichki qonun qoidalari».
 * productCode null bo'lsa — raqamdan keyin «Darsliklar» ro'yxati.
 */
const OFFERS: Record<string, { offer: string; productCode: string | null }> = {
  b: { offer: "boshqaruv", productCode: "1" },
  q: { offer: "qoidalar", productCode: "323" },
  x: { offer: "xodimlar", productCode: "323" },
  v: { offer: "vaqt", productCode: "1" },
  m: { offer: "bonus", productCode: "323" },
};

/** Funnel hisobotidagi video bosqichi: 1-darslik → 1, 2-darslik → 2 */
const VIDEO_STEPS: Record<string, string> = { "1": "1", "323": "2" };

export function funnelVideoStep(productCode: string): string {
  return VIDEO_STEPS[productCode] ?? productCode;
}

export interface FunnelEntry {
  token: string;
  /** boshqaruv | qoidalar | xodimlar | vaqt | bonus */
  offer: string;
  /** null — bu sahifa uchun darslik yo'q */
  productCode: string | null;
}

/** start parametri funnel tokenimi — qaysi sayt va qaysi kurs */
export function parseFunnelToken(payload: string | null | undefined): FunnelEntry | null {
  const token = (payload ?? "").trim();
  if (!FUNNEL_TOKEN_RE.test(token)) return null;
  const o = OFFERS[token[0]];
  return o ? { token, offer: o.offer, productCode: o.productCode } : null;
}

type FunnelUser = Pick<User, "telegramId" | "username" | "firstName" | "lastName"> & { languageCode?: string | null };

export type FunnelEvent =
  | { type: "video"; step: string }
  | { type: "lead"; phone: string }
  | { type: "purchase"; value: number; currency: "UZS"; orderId: string };

export interface FunnelOptions {
  url?: string;
  secret?: string;
  fetchImpl?: typeof fetch;
}

const TIMEOUT_MS = 5_000;

function settings(opts: FunnelOptions): { base: string; secret: string; fetchImpl: typeof fetch } | null {
  const base = (opts.url ?? config.FUNNEL_URL ?? "").replace(/\/+$/, "");
  const secret = opts.secret ?? config.FUNNEL_BOT_SECRET ?? "";
  if (!base || !secret) return null;
  return { base, secret, fetchImpl: opts.fetchImpl ?? fetch };
}

/** POST; javobning holat kodi (null — javob olinmadi) */
async function post(path: string, body: object, opts: FunnelOptions): Promise<number | null> {
  const s = settings(opts);
  if (!s) return null;
  try {
    const res = await s.fetchImpl(s.base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bot-Secret": s.secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok && res.status !== 404) logger.warn({ path, status: res.status }, "funnel server so'rovni qabul qilmadi");
    return res.status;
  } catch (err) {
    logger.warn({ err, path }, "funnel serverga ulanib bo'lmadi");
    return null;
  }
}

function startBody(user: FunnelUser, token: string | null): object {
  return {
    token,
    tg_id: user.telegramId.toString(),
    username: user.username ?? undefined,
    first_name: user.firstName ?? undefined,
    last_name: user.lastName ?? undefined,
    language_code: user.languageCode ?? undefined,
  };
}

function eventBody(user: FunnelUser, ev: FunnelEvent): object {
  const tg_id = user.telegramId.toString();
  switch (ev.type) {
    case "video":
      return { tg_id, type: "video", step: ev.step };
    case "lead":
      return { tg_id, type: "lead", phone: ev.phone, first_name: user.firstName ?? undefined, last_name: user.lastName ?? undefined };
    case "purchase":
      return { tg_id, type: "purchase", value: ev.value, currency: ev.currency, order_id: ev.orderId };
  }
}

// Bir foydalanuvchining so'rovlari ketma-ket boradi: «start» (token bilan) «lead»dan oldin yetib borishi kerak,
// aks holda server odamni reklamaga bog'lay olmaydi
const queues = new Map<string, Promise<unknown>>();

function enqueue<T>(key: string, job: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.then(job, job);
  queues.set(key, run);
  void run.finally(() => {
    if (queues.get(key) === run) queues.delete(key);
  });
  return run;
}

/** /start: har safar (tokensiz ham). true — server qabul qildi */
export function funnelStart(user: FunnelUser, token: string | null, opts: FunnelOptions = {}): Promise<boolean> {
  if (!settings(opts)) return Promise.resolve(false);
  return enqueue(user.telegramId.toString(), async () => (await post("/api/bot/start", startBody(user, token), opts)) === 200);
}

/**
 * Voqea (video / lead / purchase). Server odamni tanimasa (404 — integratsiyadan oldin start bosgan) —
 * avval tokensiz start yuboriladi, keyin voqea qayta yuboriladi.
 */
export function funnelEvent(user: FunnelUser, ev: FunnelEvent, opts: FunnelOptions = {}): Promise<boolean> {
  if (!settings(opts)) return Promise.resolve(false);
  return enqueue(user.telegramId.toString(), async () => {
    const body = eventBody(user, ev);
    let status = await post("/api/bot/event", body, opts);
    if (status === 404 && (await post("/api/bot/start", startBody(user, null), opts)) === 200) {
      status = await post("/api/bot/event", body, opts);
    }
    return status === 200;
  });
}
