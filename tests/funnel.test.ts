import { describe, expect, it, vi } from "vitest";
import { funnelEvent, funnelStart, funnelVideoStep, parseFunnelToken } from "../src/services/funnel";

const user = { telegramId: 123456789n, username: "ali_v", firstName: "Ali", lastName: null };
const opts = (fetchImpl: typeof fetch) => ({ url: "https://funnel.example.uz/", secret: "s3cret", fetchImpl });
const res = (status: number) => new Response("{}", { status });
const bodyOf = (fetchImpl: ReturnType<typeof vi.fn>, i: number) => JSON.parse(fetchImpl.mock.calls[i][1].body as string);

describe("funnel token", () => {
  it("offer harfi bo'yicha sayt va kurs aniqlanadi", () => {
    expect(parseFunnelToken("qDi8ZpEjLq1c")).toEqual({ token: "qDi8ZpEjLq1c", offer: "qoidalar", productCode: "323" });
    expect(parseFunnelToken("bA1b2C3d4E5f")).toMatchObject({ offer: "boshqaruv", productCode: "1" });
    // Darsliksiz sahifalar — raqamdan keyin katalog
    expect(parseFunnelToken("vA1b2C3d4E5f")).toMatchObject({ offer: "vaqt", productCode: null });
    expect(parseFunnelToken("xA1b2C3d4E5f")).toMatchObject({ offer: "xodimlar", productCode: null });
    expect(parseFunnelToken("mA1b2C3d4E5f")).toMatchObject({ offer: "bonus", productCode: null });
  });
  it("video bosqichi: 1-darslik → 1, 2-darslik → 2", () => {
    expect(funnelVideoStep("1")).toBe("1");
    expect(funnelVideoStep("323")).toBe("2");
  });
  it("boshqa start parametrlari funnel token emas", () => {
    for (const p of ["cbtqju9", "4b_instagram", "tolov", "zA1b2C3d4E5f", "qDi8ZpEjLq1", "qDi8ZpEjLq1c2", "qDi8Zp-jLq1c", "", null]) {
      expect(parseFunnelToken(p)).toBeNull();
    }
  });
});

describe("funnel server so'rovlari", () => {
  it("manzil yoki kalit bo'lmasa — so'rov yuborilmaydi", async () => {
    const fetchImpl = vi.fn();
    expect(await funnelStart(user, "qDi8ZpEjLq1c", { url: "", secret: "s", fetchImpl })).toBe(false);
    expect(await funnelEvent(user, { type: "video", step: "1" }, { url: "https://f.uz", secret: "", fetchImpl })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("start: token, tg_id va ism; X-Bot-Secret header", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(200));
    expect(await funnelStart({ ...user, languageCode: "uz" }, "qDi8ZpEjLq1c", opts(fetchImpl))).toBe(true);
    expect(fetchImpl.mock.calls[0][0]).toBe("https://funnel.example.uz/api/bot/start");
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ "X-Bot-Secret": "s3cret" });
    expect(bodyOf(fetchImpl, 0)).toEqual({ token: "qDi8ZpEjLq1c", tg_id: "123456789", username: "ali_v", first_name: "Ali", language_code: "uz" });
  });

  it("lead, video va purchase — hujjatdagi formatda", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(res(200));
    await funnelEvent(user, { type: "lead", phone: "+998901234567" }, opts(fetchImpl));
    await funnelEvent(user, { type: "video", step: "2" }, opts(fetchImpl));
    await funnelEvent(user, { type: "purchase", value: 1_800_000, currency: "UZS", orderId: "110" }, opts(fetchImpl));
    expect(fetchImpl.mock.calls.every((c) => c[0] === "https://funnel.example.uz/api/bot/event")).toBe(true);
    expect(bodyOf(fetchImpl, 0)).toEqual({ tg_id: "123456789", type: "lead", phone: "+998901234567", first_name: "Ali" });
    expect(bodyOf(fetchImpl, 1)).toEqual({ tg_id: "123456789", type: "video", step: "2" });
    expect(bodyOf(fetchImpl, 2)).toEqual({ tg_id: "123456789", type: "purchase", value: 1_800_000, currency: "UZS", order_id: "110" });
  });

  it("server odamni tanimasa (404) — avval tokensiz start, keyin voqea qayta yuboriladi", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(res(404)).mockResolvedValueOnce(res(200)).mockResolvedValueOnce(res(200));
    expect(await funnelEvent(user, { type: "lead", phone: "998901234567" }, opts(fetchImpl))).toBe(true);
    expect(fetchImpl.mock.calls.map((c) => String(c[0]).replace("https://funnel.example.uz", ""))).toEqual([
      "/api/bot/event",
      "/api/bot/start",
      "/api/bot/event",
    ]);
    expect(bodyOf(fetchImpl, 1).token).toBeNull();
  });

  it("server ishlamasa — xato tashlanmaydi, bot davom etadi", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    expect(await funnelStart(user, null, opts(fetchImpl))).toBe(false);
    expect(await funnelEvent(user, { type: "video", step: "1" }, opts(fetchImpl))).toBe(false);
  });

  it("bir odamning so'rovlari ketma-ket: start tugamaguncha lead yuborilmaydi", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = vi.fn(async (url: string) => {
      order.push(`${url.endsWith("start") ? "start" : "event"}:begin`);
      if (url.endsWith("start")) await gate;
      order.push(`${url.endsWith("start") ? "start" : "event"}:end`);
      return res(200);
    }) as unknown as typeof fetch;
    const a = funnelStart(user, "qDi8ZpEjLq1c", opts(fetchImpl));
    const b = funnelEvent(user, { type: "lead", phone: "998901234567" }, opts(fetchImpl));
    await Promise.resolve();
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["start:begin", "start:end", "event:begin", "event:end"]);
  });
});
