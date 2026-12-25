import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InputFile } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { prisma } from "../src/db";
import { config } from "../src/config";
import { createBot } from "../src/bot/bot";
import { deliverApproved } from "../src/bot/admin/reviewActions";
import { parseFreeAmount } from "../src/bot/handlers/customer";
import { installEmptyTextGuard } from "../src/bot/emptyText";
import type { BotContext } from "../src/bot/context";
import { resetButtons, setButtonColors, setButtons } from "../src/services/buttons";
import { addCard } from "../src/services/cards";
import { invalidateSettings, setSetting } from "../src/services/settings";
import { installSupportButtonTracker, syncSupportButtons } from "../src/services/supportButtons";
import { saveEditableTexts, setTextsEnabled } from "../src/services/texts";
import { invalidateTexts } from "../src/i18n";
import { uz } from "../src/i18n/locales/uz";
import { ru } from "../src/i18n/locales/ru";

const enabled = !!process.env.TEST_DATABASE_URL;

// ---------- Soxta Telegram: bot API chaqiruvlarini yozib boradi, tarmoqqa chiqmaydi ----------

interface Call {
  method: string;
  payload: Record<string, unknown>;
}

const BOT_INFO = {
  id: 42,
  is_bot: true,
  first_name: "Test bot",
  username: "test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as UserFromGetMe;

let calls: Call[] = [];
let seq = 1000;
/** Keyingi sendMessage xato bilan tugaydi (xato ushlagichni tekshirish uchun) */
let failNextSend = false;
/** Keyingi N ta sendDocument "fayl juda katta" (413) bilan rad etiladi */
let tooLargeDocs = 0;

function fakeResult(method: string, payload: Record<string, unknown>): unknown {
  const message = () => ({
    message_id: ++seq,
    date: Math.floor(Date.now() / 1000),
    chat: { id: Number(payload.chat_id), type: "private" },
    text: typeof payload.text === "string" ? payload.text : undefined,
  });
  switch (method) {
    case "sendVideo":
      // Haqiqiy Telegram javobidagidek: yuborilgan videoning file_id si qaytadi
      return { ...message(), video: { file_id: String(payload.video), file_unique_id: "uv", width: 720, height: 1280, duration: 60 } };
    case "sendMessage":
    case "sendPhoto":
    case "sendDocument":
      return message();
    case "editMessageText":
      return { ...message(), message_id: Number(payload.message_id) };
    case "copyMessage":
      return { message_id: ++seq };
    case "getMe":
      return BOT_INFO;
    case "createChatInviteLink":
      return { invite_link: `https://t.me/+t${++seq}` };
    default:
      return true;
  }
}

function makeBot(): Bot<BotContext> {
  const bot = createBot("123:test-token", { botInfo: BOT_INFO });
  bot.api.config.use(async (_prev, method, payload) => {
    const p = (payload ?? {}) as Record<string, unknown>;
    calls.push({ method, payload: p });
    if (method === "sendDocument") {
      // Haqiqiy yuklashdagidek fayl oqimi oxirigacha o'qiladi (aks holda yozuvchi kutib qoladi)
      let bytes = 0;
      for await (const chunk of (await (p.document as InputFile).toRaw()) as AsyncIterable<Uint8Array>) bytes += chunk.length;
      p.bytes = bytes;
      if (tooLargeDocs > 0) {
        tooLargeDocs--;
        return { ok: false, error_code: 413, description: "Request Entity Too Large" } as unknown as Awaited<ReturnType<typeof _prev>>;
      }
    }
    if (failNextSend && method === "sendMessage") {
      failNextSend = false;
      throw new Error("soxta tarmoq xatosi");
    }
    return { ok: true, result: fakeResult(method, p) } as unknown as Awaited<ReturnType<typeof _prev>>;
  });
  // Soxta tarmoq createBot dagi transformerlarni chetlab o'tadi — bo'sh matn himoyasi uning ustidan qayta o'rnatiladi
  installEmptyTextGuard(bot.api);
  return bot;
}

// ---------- Update yasash ----------

interface TgUser {
  id: number;
  is_bot: false;
  first_name: string;
  language_code?: string;
  username?: string;
}

const AZIZ: TgUser = { id: 5001, is_bot: false, first_name: "Aziz", language_code: "uz", username: "aziz" };
const ADMIN: TgUser = { id: 9001, is_bot: false, first_name: "Admin" };
let updateId = 1;
const now = () => Math.floor(Date.now() / 1000);
const chatOf = (u: TgUser) => ({ id: u.id, type: "private" as const, first_name: u.first_name });

function text(t: string, from: TgUser = AZIZ): Update {
  const cmd = t.startsWith("/") ? [{ type: "bot_command" as const, offset: 0, length: t.split(" ")[0].length }] : undefined;
  return { update_id: updateId++, message: { message_id: ++seq, date: now(), chat: chatOf(from), from, text: t, entities: cmd } };
}

function contact(phone: string, from: TgUser = AZIZ): Update {
  return {
    update_id: updateId++,
    message: { message_id: ++seq, date: now(), chat: chatOf(from), from, contact: { phone_number: phone, first_name: from.first_name, user_id: from.id } },
  };
}

function videoNote(from: TgUser = AZIZ): Update {
  return {
    update_id: updateId++,
    message: { message_id: ++seq, date: now(), chat: chatOf(from), from, video_note: { file_id: "krujok1", file_unique_id: "u1", length: 384, duration: 20 } },
  };
}

function video(from: TgUser = AZIZ): Update {
  return {
    update_id: updateId++,
    message: { message_id: ++seq, date: now(), chat: chatOf(from), from, video: { file_id: "video1", file_unique_id: "u2", width: 720, height: 1280, duration: 60 } },
  };
}

/** Telegram kanalidan forward qilingan xabar (matn yoki rasm izoh bilan) */
function forwarded(from: TgUser, content: { text: string } | { caption: string; photo: true }): Update {
  const body =
    "text" in content
      ? { text: content.text }
      : { caption: content.caption, photo: [{ file_id: "photo1", file_unique_id: "p1", width: 800, height: 600 }] };
  return {
    update_id: updateId++,
    message: {
      message_id: ++seq,
      date: now(),
      chat: chatOf(from),
      from,
      forward_origin: { type: "channel", date: now(), chat: { id: -100777, type: "channel", title: "Verda kanal" }, message_id: 55 },
      ...body,
    },
  } as Update;
}

function callback(data: string, from: TgUser = AZIZ): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: String(updateId),
      from,
      chat_instance: "ci",
      data,
      message: { message_id: 77, date: now(), chat: chatOf(from), from: BOT_INFO, text: "oldingi ekran" },
    },
  };
}

// ---------- Tekshiruv yordamchilari ----------

const sent = () => calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
const lastScreen = () => sent().at(-1)!;
const textOf = (c: Call) => String(c.payload.text ?? "");
const answers = () => calls.filter((c) => c.method === "answerCallbackQuery");

interface Button {
  text: string;
  callback_data?: string;
  url?: string;
  style?: string;
  copy_text?: { text: string };
  web_app?: { url: string };
}
function buttons(c: Call): Button[] {
  const markup = c.payload.reply_markup as { inline_keyboard?: Button[][]; keyboard?: { text: string }[][] } | undefined;
  if (markup?.inline_keyboard) return markup.inline_keyboard.flat();
  return (markup?.keyboard ?? []).flat().map((b) => ({ text: b.text }));
}
const hasButton = (c: Call, data: string) => buttons(c).some((b) => b.callback_data === data);

async function reset() {
  await prisma.$executeRawUnsafe(
    `TRUNCATE support_button_messages, notifications, broadcast_recipients, broadcasts, events, audit_log, messages, reminders, access_grants, receipts, orders, promo_codes, cards, products, admins, settings, texts, users RESTART IDENTITY CASCADE`,
  );
  invalidateSettings();
  invalidateTexts();
  await prisma.product.createMany({
    data: [
      { code: "4b", title: "4 bosqichli", price: 1_250_000, channelId: -1001n, sortOrder: 1 },
      { code: "qd", title: "Qoidalar", price: 800_000, channelId: -1002n, sortOrder: 2 },
    ],
  });
  await addCard("8600123412341234", "A. Karimov");
  await prisma.admin.create({ data: { telegramId: BigInt(ADMIN.id), role: "admin", name: "Admin" } });
  calls = [];
}

describe.skipIf(!enabled)("bot oqimlari (integratsion)", () => {
  let bot: Bot<BotContext>;
  beforeEach(async () => {
    await reset();
    bot = makeBot();
  });
  afterAll(() => prisma.$disconnect());

  const send = async (...updates: Update[]) => {
    for (const u of updates) await bot.handleUpdate(u);
  };

  it("/start: yangi foydalanuvchi yaratiladi, telefon so'raladi, keyin salomlashuv va darsliklar", async () => {
    await send(text("/start"));
    const user = await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(AZIZ.id) } });
    expect(user.firstName).toBe("Aziz");
    expect(textOf(lastScreen())).toContain("Raqamni yuborish»</b> tugmasini bosing");
    expect(buttons(lastScreen())[0].text).toBe(uz.phone_button);
    // Raqam tugmasi doim ko'rinadi, ostida «Darsliklar» va «Yordam»
    const kb = lastScreen().payload.reply_markup as { is_persistent?: boolean; one_time_keyboard?: boolean };
    expect(kb.is_persistent).toBe(true);
    expect(kb.one_time_keyboard).toBeUndefined();
    expect(buttons(lastScreen()).map((b) => b.text)).toEqual([uz.phone_button, uz.menu_products, uz.menu_help]);

    calls = [];
    await send(contact("+998 90 123 45 67"));
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).phone).toBe("+998901234567");
    const menu = sent()[0];
    expect(buttons(menu).map((b) => b.text)).toEqual([uz.menu_products, uz.menu_help]);
    expect(textOf(lastScreen())).toContain("Darsliklar");
    expect(hasButton(lastScreen(), "p:4b")).toBe(true);
    // Mini App olib tashlangan: hech qanday web_app tugmasi yo'q
    expect(buttons(lastScreen()).some((b) => b.web_app)).toBe(false);

    calls = [];
    await send(text("/start"));
    expect(textOf(sent()[0])).toContain("Qaytganingizdan xursandmiz, Aziz");
  });

  it("profil: yuklanish holati, keyin ma'lumotlar bilan tahrirlanadi; orqaga va bosh menyu bor", async () => {
    await send(text("/start"), contact("+998901234567"));
    calls = [];
    await send(text(uz.menu_profile));
    expect(textOf(sent()[0])).toBe(uz.loading);
    const profile = lastScreen();
    expect(profile.method).toBe("editMessageText");
    expect(textOf(profile)).toContain(String(AZIZ.id));
    expect(textOf(profile)).toContain("+998 90 123 45 67");
    expect(hasButton(profile, "nav:home")).toBe(true);
    expect(hasButton(profile, "set:phone")).toBe(true);
  });

  it("til: ruschaga o'tadi, menyu yangi tilda, ruscha tugma ham ishlaydi", async () => {
    await send(text("/start"), contact("+998901234567"));
    calls = [];
    await send(callback("set:lang:ru"));
    expect((await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(AZIZ.id) } })).language).toBe("ru");
    expect(textOf(sent()[0])).toContain("Настройки");
    const confirm = lastScreen();
    expect(textOf(confirm)).toBe(ru.language_changed);
    expect(buttons(confirm)[0].text).toBe(ru.menu_products);

    calls = [];
    await send(text(ru.menu_products));
    expect(textOf(lastScreen())).toContain("Учебники");
  });

  it("yangiliklar obunasini o'chirish/yoqish", async () => {
    await send(text("/start"), contact("+998901234567"));
    await send(callback("set:news"));
    expect((await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(AZIZ.id) } })).newsEnabled).toBe(false);
    await send(callback("set:news"));
    expect((await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(AZIZ.id) } })).newsEnabled).toBe(true);
  });

  it("erkin to'lov (start=tolov): kurs tanlanadi, summa yoziladi, Payme/Click; to'lansa kurs ochilmaydi", async () => {
    expect(parseFreeAmount("900 000")).toBe(900_000);
    expect(parseFreeAmount("1.200.000 so'm")).toBe(1_200_000);
    expect(parseFreeAmount("900000 сум")).toBe(900_000);
    expect(parseFreeAmount("50 foiz")).toBeNull();
    const cfg = config as unknown as Record<string, unknown>;
    const online = { PAYME_MERCHANT_ID: "5e730e8e0b852a417aa49ceb", PAYME_KEY: "payme-key", CLICK_SERVICE_ID: "12345", CLICK_MERCHANT_ID: "6789", CLICK_SECRET_KEY: "click-secret" };
    const saved = Object.fromEntries(Object.keys(online).map((k) => [k, cfg[k]]));
    Object.assign(cfg, online);
    try {
      // Raqamsiz odam: avval raqam, keyin kurs tanlash
      await send(text("/start tolov"));
      expect(buttons(lastScreen())[0].text).toBe(uz.phone_button);
      calls = [];
      await send(contact("+998901234567"));
      expect(hasButton(lastScreen(), "fp:4b") && hasButton(lastScreen(), "fp:qd")).toBe(true);
      await send(callback("fp:qd"));
      expect(textOf(lastScreen())).toContain("summasini yozib yuboring");
      await send(text("500"));
      expect(textOf(lastScreen())).toContain("Summani raqam bilan yozing");
      await send(text("900 000 so'm"));
      const order = await prisma.order.findFirstOrThrow({ include: { product: true } });
      expect(order).toMatchObject({ source: "free_pay", amount: 900_000, customAmount: true, status: "new" });
      expect(order.product.code).toBe("qd");
      const urls = buttons(lastScreen()).flatMap((b) => (b.url ? [b.url] : []));
      expect(urls.some((u) => u.startsWith("https://checkout.paycom.uz/"))).toBe(true);
      expect(urls.some((u) => u.startsWith("https://my.click.uz/") && u.includes("amount=900000"))).toBe(true);

      // Oddiy xarid erkin to'lov buyurtmasini qayta ishlatmaydi (to'liq narx bilan alohida buyurtma)
      await send(callback("buy:qd"));
      expect(await prisma.order.count({ where: { productId: order.productId, amount: 800_000, id: { not: order.id } } })).toBe(1);
      // Kurs uchun ochiq buyurtma turganda ham yana erkin to'lov qilsa bo'ladi
      await send(text("/start tolov"), callback("fp:qd"), text("400000"));
      expect(await prisma.order.count({ where: { source: "free_pay", status: "new" } })).toBe(2);

      // To'landi: kurs ochilmaydi, mijozga «to'lov qabul qilindi»
      await prisma.order.update({ where: { id: order.id }, data: { status: "approved", paymentMethod: "payme", paidAt: new Date() } });
      calls = [];
      await deliverApproved(bot.api, order.id);
      expect(await prisma.accessGrant.count()).toBe(0);
      expect(sent().some((c) => textOf(c).includes("To'lovingiz qabul qilindi"))).toBe(true);
    } finally {
      Object.assign(cfg, saved);
    }
  });

  it("Payme va Click tugmalari to'g'ridan-to'g'ri to'lov tizimiga (ilovada ochiladi), qisqa havola orqali emas", async () => {
    const cfg = config as unknown as Record<string, unknown>;
    const online = {
      PAYME_MERCHANT_ID: "5e730e8e0b852a417aa49ceb",
      PAYME_KEY: "payme-key",
      PAYME_TEST_MODE: false,
      CLICK_SERVICE_ID: "12345",
      CLICK_MERCHANT_ID: "6789",
      CLICK_SECRET_KEY: "click-secret",
    };
    const saved = Object.fromEntries(Object.keys(online).map((k) => [k, cfg[k]]));
    Object.assign(cfg, online);
    try {
      await send(text("/start"), contact("+998901234567"));
      calls = [];
      await send(callback("buy:4b"));
      const order = await prisma.order.findFirstOrThrow();
      const urls = buttons(lastScreen()).flatMap((b) => (b.url ? [b.url] : []));
      // Ranglar: Payme yashil, Click ko'k
      const styleOf = (prefix: string) => buttons(lastScreen()).find((b) => b.url?.startsWith(prefix))?.style;
      expect(styleOf("https://checkout.paycom.uz/")).toBe("success");
      expect(styleOf("https://my.click.uz/")).toBe("primary");
      const payme = urls.find((u) => u.startsWith("https://checkout.paycom.uz/"));
      expect(payme).toBeDefined();
      expect(Buffer.from(new URL(payme!).pathname.slice(1), "base64").toString()).toContain(`ac.order_id=${order.id};a=${order.amount * 100}`);
      expect(urls.some((u) => u.startsWith("https://my.click.uz/services/pay/?"))).toBe(true);
      // O'z domenimiz orqali yo'naltirish ilovani ochmaydi
      expect(urls.some((u) => u.includes("/pay/payme/") || u.includes("/pay/click/"))).toBe(false);

      // Paneldan tanlangan ranglar: Payme qizil, Click rangsiz, karta nusxalash ko'k, «Darslikni olaman» yashil
      await setButtonColors({ "payment.pay_payme": "danger", "payment.pay_click": null, "payment.copy_card": "primary", "product.buy": "success" });
      calls = [];
      await send(callback(`pay:${order.id}`));
      expect(styleOf("https://checkout.paycom.uz/")).toBe("danger");
      expect(styleOf("https://my.click.uz/")).toBeUndefined();
      expect(buttons(lastScreen()).find((b) => b.copy_text)?.style).toBe("primary");
      calls = [];
      await send(callback("p:4b"));
      expect(buttons(lastScreen()).find((b) => b.callback_data === "buy:4b")?.style).toBe("success");
      await resetButtons();
    } finally {
      Object.assign(cfg, saved);
    }
  });

  it("buyurtma: to'lov ma'lumoti (karta nusxalash), bekor qilish tasdiq bilan", async () => {
    await send(text("/start"), contact("+998901234567"));
    calls = [];
    await send(callback("buy:4b"));
    const pay = lastScreen();
    expect(pay.method).toBe("sendMessage");
    expect(textOf(pay)).toContain("1 250 000 so'm");
    expect(buttons(pay).find((b) => b.copy_text)?.copy_text?.text).toBe("8600123412341234");
    const order = await prisma.order.findFirstOrThrow();
    // To'lov ekranida "Buyurtmani bekor qilish" tugmasi yo'q
    expect(hasButton(pay, `ord:cancel:${order.id}`)).toBe(false);
    expect(buttons(pay).some((b) => b.text.includes("bekor"))).toBe(false);
    // Support username sozlanmagan — "Savol berish" tugmasi chiqmaydi
    expect(buttons(pay).some((b) => b.url)).toBe(false);
    // Sozlangan — "Savol berish" support profiliga olib boradi
    await setSetting("support_username", "my_support");
    calls = [];
    await send(callback(`pay:${order.id}`));
    expect(buttons(lastScreen()).find((b) => b.text === uz.btn_ask)?.url).toBe("https://t.me/my_support");
    await setSetting("support_username", null);

    // Eski xabardagi tugma bosilsa — bekor qilish tasdiq bilan ishlaydi
    await send(callback(`ord:cancel:${order.id}`));
    expect(textOf(lastScreen())).toContain(`#${order.id}`);
    expect(hasButton(lastScreen(), `ord:cancel_ok:${order.id}`)).toBe(true);
    // "Yo'q" — to'lov ekraniga qaytadi, buyurtma o'zgarmaydi
    expect(hasButton(lastScreen(), `pay:${order.id}`)).toBe(true);

    await send(callback(`ord:cancel_ok:${order.id}`));
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("cancelled");
    // Ikkinchi marta — bekor qilib bo'lmaydi
    calls = [];
    await send(callback(`ord:cancel_ok:${order.id}`));
    expect(answers().at(-1)?.payload.show_alert).toBe(true);
  });

  it("reklamadan kelgan odam: ortidan bo'sh /start kelsa ham raqamdan keyin o'sha kurs ko'rsatiladi", async () => {
    await send(text("/start qd"), text("/start"));
    expect(textOf(lastScreen())).toContain("Qoidalar");
    calls = [];
    await send(contact("+998901234567"));
    expect(hasButton(lastScreen(), "p:4b")).toBe(false);
    expect(await prisma.event.count({ where: { name: "product_view", payload: { path: ["product"], equals: "qd" } } })).toBe(1);
  });

  it("funnel sayt tokeni (start=qDi8ZpEjLq1c): qaysi saytdan kelgani yoziladi, raqamdan keyin o'sha mavzudagi kurs", async () => {
    await prisma.product.create({ data: { code: "323", title: "Kompaniyani ichki qonun qoidalari", price: 1_800_000, channelId: -1003n, sortOrder: 3 } });
    await send(text("/start qDi8ZpEjLq1c"));
    expect(textOf(lastScreen()).toLowerCase()).toContain("qonun qoidalari");
    const start = await prisma.event.findFirstOrThrow({ where: { name: "start" } });
    expect(start.payload).toMatchObject({ product: "323", source: "sayt_qoidalar" });
    calls = [];
    await send(contact("+998901234567"));
    expect(await prisma.event.count({ where: { name: "product_view", payload: { path: ["product"], equals: "323" } } })).toBe(1);
  });

  it("funnel sayt sahifasining darsligi botda yo'q (start=xAb3xK9pLmZ2): «noto'g'ri havola» yo'q, raqamdan keyin Darsliklar ro'yxati", async () => {
    await send(text("/start qd"), text("/start xAb3xK9pLmZ2"));
    expect(calls.some((c) => /noto'g'ri|eskirgan/i.test(textOf(c)))).toBe(false);
    const start = await prisma.event.findFirstOrThrow({ where: { name: "start" }, orderBy: { id: "desc" } });
    expect(start.payload).toMatchObject({ product: null, source: "sayt_xodimlar" });
    calls = [];
    await send(contact("+998901234567"));
    // Oldingi reklamadagi kurs emas — katalog
    expect(await prisma.event.count({ where: { name: "product_view" } })).toBe(0);
    expect(hasButton(lastScreen(), "p:4b") && hasButton(lastScreen(), "p:qd")).toBe(true);
  });

  it("raqamni qo'lda yozish: qabul qilinadi va o'sha kurs ko'rsatiladi; raqamga o'xshamagan matn — ko'rsatma", async () => {
    await send(text("/start qd"));
    calls = [];
    await send(text("salom, video qani?"));
    expect(textOf(lastScreen())).toContain("tugmasini bosing");
    expect((await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(AZIZ.id) } })).phone).toBeNull();
    await send(text("88 842 00 82"));
    const user = await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(AZIZ.id) } });
    expect(user.phone).toBe("+998888420082");
    expect(await prisma.event.count({ where: { name: "product_view", payload: { path: ["product"], equals: "qd" } } })).toBe(1);
    // Raqami bor odamning raqamga o'xshash xabari raqamni o'zgartirmaydi
    await send(text("+998 90 111 22 33"));
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).phone).toBe("+998888420082");
  });

  it("to'lov havolasi (start=tolov-<kod>): telefon so'raladi, keyin darhol to'lov oynasi", async () => {
    await send(text("/start tolov-4b"));
    expect(await prisma.order.count()).toBe(0);
    await send(contact("+998901234567"));
    const order = await prisma.order.findFirstOrThrow({ include: { product: true } });
    expect(order.product.code).toBe("4b");
    expect(order.status).toBe("new");
    // Telefon bor odam — havola darhol to'lov oynasini ochadi, takror bosilsa yangi buyurtma yaratilmaydi
    await send(text("/start tolov-4b"));
    expect(await prisma.order.count()).toBe(1);
    // Noto'g'ri kod — oddiy start (xato yo'q)
    await send(text("/start tolov-yoq"));
    expect(await prisma.order.count()).toBe(1);
  });

  it("boshqa odamning buyurtmasini ko'rib/bekor qilib bo'lmaydi", async () => {
    const other: TgUser = { id: 5002, is_bot: false, first_name: "Vali" };
    await send(text("/start"), contact("+998901234567"), callback("buy:4b"));
    const order = await prisma.order.findFirstOrThrow();
    await send(text("/start", other), contact("+998907654321", other));
    calls = [];
    await send(callback(`ord:cancel_ok:${order.id}`, other), callback(`pay:${order.id}`, other));
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("new");
    expect(sent()).toHaveLength(0);
  });

  it("pagination: 10 dan ortiq darslik sahifalarga bo'linadi", async () => {
    await prisma.product.createMany({
      data: Array.from({ length: 9 }, (_, i) => ({ code: `x${i}`, title: `Darslik ${i}`, price: 1000, sortOrder: 10 + i })),
    });
    await send(text("/start"), contact("+998901234567"));
    const first = lastScreen();
    expect(hasButton(first, "nav:cat:2")).toBe(true);
    await send(callback("nav:cat:2"));
    const second = lastScreen();
    expect(buttons(second).some((b) => b.text === "2 / 2")).toBe(true);
    expect(hasButton(second, "nav:cat:1")).toBe(true);
  });

  it("«Videoni ko'rdingizmi?»: javob saqlanadi, tugmalar olinadi va javobga mos xabar boradi", async () => {
    await setSetting("support_username", "verda_admin");
    await send(text("/start"), contact("+998901234567"));
    const user = await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(AZIZ.id) } });
    const product = await prisma.product.findUniqueOrThrow({ where: { code: "4b" } });
    const stored = () => prisma.watchAnswer.findUnique({ where: { userId_productId: { userId: user.id, productId: product.id } } });

    calls = [];
    await send(callback("wa:n:4b"));
    expect((await stored())?.answer).toBe("no");
    expect(calls.some((c) => c.method === "editMessageReplyMarkup")).toBe(true);
    expect(textOf(lastScreen())).toContain("Hechqisi yo'q");
    expect(hasButton(lastScreen(), "p:4b")).toBe(true);
    expect(buttons(lastScreen()).some((b) => b.url === "https://t.me/verda_admin")).toBe(true);

    await send(callback("wa:p:4b"));
    expect((await stored())?.answer).toBe("partial");
    expect(textOf(lastScreen())).toContain("Yaxshi boshlabsiz");
    expect(hasButton(lastScreen(), "p:4b")).toBe(true);

    await send(callback("wa:y:4b"));
    expect((await stored())?.answer).toBe("yes");
    expect(textOf(lastScreen())).toContain("Juda yaxshi");
    expect(hasButton(lastScreen(), "p:4b")).toBe(false);
    expect(buttons(lastScreen()).map((b) => b.url)).toEqual(["https://t.me/verda_admin"]);
    expect(await prisma.watchAnswer.count()).toBe(1);
    expect(await prisma.event.count({ where: { name: "video_answer" } })).toBe(3);
  });

  it("krujok broadcast: admin yuboradi → darslik, matn, tasdiq → mijozga krujok va tugmali matn; mijozning krujogi tarqatilmaydi", async () => {
    // Aziz «Qoidalar» darsligini ochgan (qiziqqan), admin — yo'q
    await send(text("/start"), contact("+998901234567"), callback("p:qd"), text("/start", ADMIN));
    calls = [];
    await send(videoNote(AZIZ));
    expect(textOf(lastScreen())).toContain(uz.receipt_invalid.slice(0, 20));

    await send(videoNote(ADMIN));
    expect(hasButton(lastScreen(), "bc:c:qd")).toBe(true);
    await send(callback("bc:c:qd", ADMIN), text("{ism}, darslikni ko'ring 👇", ADMIN));
    expect(calls.some((c) => c.method === "sendVideoNote")).toBe(true);
    // Ko'rinishda adminning o'z ismi
    expect(calls.some((c) => textOf(c) === "Admin, darslikni ko'ring 👇")).toBe(true);
    expect(hasButton(lastScreen(), "bc:a:n")).toBe(true);
    expect(await prisma.broadcast.count()).toBe(0);

    await send(callback("bc:a:i", ADMIN));
    expect(textOf(lastScreen())).toContain("1 kishi");
    expect(hasButton(lastScreen(), "bc:go:i")).toBe(true);
    calls = [];
    await send(callback("bc:go:i", ADMIN), callback("bc:go:i", ADMIN));
    await vi.waitFor(async () => expect((await prisma.broadcast.findFirstOrThrow()).status).toBe("completed"), { timeout: 10_000 });
    expect(await prisma.broadcast.count()).toBe(1);
    const toAziz = calls.filter((c) => c.payload.chat_id === AZIZ.id && (c.method === "sendVideoNote" || c.method === "sendMessage"));
    expect(toAziz.map((c) => c.method)).toEqual(["sendVideoNote", "sendMessage"]);
    expect(toAziz[0].payload.video_note).toBe("krujok1");
    expect(hasButton(toAziz[1], "p:qd")).toBe(true);
    // {ism} — har kimga o'z ismi
    expect(textOf(toAziz[1])).toBe("Aziz, darslikni ko'ring 👇");
    expect(calls.some((c) => c.method === "forwardMessage")).toBe(false);
    // Qiziqmaganga bormaydi
    expect(calls.some((c) => c.method === "sendVideoNote" && c.payload.chat_id === ADMIN.id)).toBe(false);
  });

  it("oddiy video broadcast: «Xabar tarqatish» bosilgandan keyingina; video + izoh + tugma bitta xabarda, tanlangan auditoriyaga", async () => {
    await send(text("/start"), contact("+998901234567"), callback("p:qd"), text("/start", ADMIN));
    const offered = () => calls.some((c) => buttons(c).some((b) => b.callback_data === "bc:c:qd"));
    // Tugma bosilmagan: admin yuborgan video tarqatishga olinmaydi (darslar oqimiga ketadi)
    calls = [];
    await send(video(ADMIN));
    expect(offered()).toBe(false);

    await send(callback("ap:bcast", ADMIN));
    expect(textOf(lastScreen())).toContain("Xabar tarqatish");
    calls = [];
    await send(video(ADMIN));
    expect(offered()).toBe(true);
    await send(callback("bc:c:qd", ADMIN), text("{ism}, darslikni ko'ring 👇", ADMIN));
    // Ko'rinish: video, izohda adminning ismi, ostida tugma
    const preview = calls.find((c) => c.method === "sendVideo" && c.payload.chat_id === ADMIN.id)!;
    expect(preview.payload.caption).toBe("Admin, darslikni ko'ring 👇");
    expect(hasButton(preview, "p:qd")).toBe(true);
    expect(await prisma.broadcast.count()).toBe(0);

    await send(callback("bc:a:i", ADMIN));
    expect(textOf(lastScreen())).toContain("1 kishi");
    calls = [];
    await send(callback("bc:go:i", ADMIN), callback("bc:go:i", ADMIN));
    await vi.waitFor(async () => expect((await prisma.broadcast.findFirstOrThrow()).status).toBe("completed"), { timeout: 10_000 });
    expect(await prisma.broadcast.count()).toBe(1);
    const toAziz = calls.filter((c) => c.payload.chat_id === AZIZ.id);
    expect(toAziz.map((c) => c.method)).toEqual(["sendVideo"]);
    expect(toAziz[0].payload.video).toBe("video1");
    expect(toAziz[0].payload.caption).toBe("Aziz, darslikni ko'ring 👇");
    expect(hasButton(toAziz[0], "p:qd")).toBe(true);
    expect(calls.some((c) => c.method === "forwardMessage")).toBe(false);
    expect(calls.some((c) => c.method === "sendVideo" && c.payload.chat_id === ADMIN.id)).toBe(false);

    // Xato yuborilgan bo'lsa: /ochir → ro'yxatdan tanlash → tasdiq → odamning chatidan o'chadi
    const bc = await prisma.broadcast.findFirstOrThrow();
    const rec = await prisma.broadcastRecipient.findFirstOrThrow({ where: { broadcastId: bc.id, status: "sent" }, include: { user: true } });
    expect(rec.telegramMessageId).not.toBeNull();
    await send(text("/ochir", ADMIN));
    expect(hasButton(lastScreen(), `bc:r:${bc.id}`)).toBe(true);
    await send(callback(`bc:r:${bc.id}`, ADMIN));
    expect(textOf(lastScreen())).toContain("chatidan o'chiriladi");
    // Oddiy odam o'chira olmaydi
    calls = [];
    await send(callback(`bc:rd:${bc.id}`, AZIZ));
    expect(calls.some((c) => c.method === "deleteMessage")).toBe(false);
    await send(callback(`bc:rd:${bc.id}`, ADMIN), callback(`bc:rd:${bc.id}`, ADMIN));
    await vi.waitFor(async () => expect(await prisma.broadcastRecipient.count({ where: { broadcastId: bc.id, telegramMessageId: { not: null } } })).toBe(0), { timeout: 10_000 });
    const deletes = calls.filter((c) => c.method === "deleteMessage");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].payload).toMatchObject({ chat_id: AZIZ.id, message_id: rec.telegramMessageId });
    await vi.waitFor(() => expect(calls.some((c) => c.method === "sendMessage" && textOf(c).includes("1 ta chatdan o'chirildi"))).toBe(true));
  });

  it("forward qilingan oddiy xabar broadcast: aynan nusxasi (copyMessage), tugmasiz yoki darslik tugmasi bilan", async () => {
    await send(text("/start"), contact("+998901234567"), callback("p:qd"), text("/start", ADMIN));
    // Tugma bosilmagan — forward qilingan matn tarqatishga olinmaydi
    calls = [];
    await send(forwarded(ADMIN, { text: "Kanal posti" }));
    expect(calls.some((c) => buttons(c).some((b) => b.callback_data === "bc:c:-"))).toBe(false);

    // 1) Matn, tugmasiz, hammaga
    await send(callback("ap:bcast", ADMIN));
    const post = forwarded(ADMIN, { text: "Yangi yil chegirmasi! 🎉" });
    await send(post);
    expect(hasButton(lastScreen(), "bc:c:-")).toBe(true);
    expect(hasButton(lastScreen(), "bc:c:qd")).toBe(true);
    calls = [];
    await send(callback("bc:c:-", ADMIN));
    const preview = calls.find((c) => c.method === "copyMessage")!;
    expect(preview.payload).toMatchObject({ chat_id: ADMIN.id, from_chat_id: ADMIN.id, message_id: post.message!.message_id });
    expect(preview.payload.reply_markup).toBeUndefined();
    // Tugmasiz — «qiziqqanlar» (darslikka bog'liq) yo'q
    expect(hasButton(lastScreen(), "bc:a:i")).toBe(false);
    expect(hasButton(lastScreen(), "bc:a:a")).toBe(true);
    await send(callback("bc:a:a", ADMIN));
    calls = [];
    await send(callback("bc:go:a", ADMIN));
    await vi.waitFor(async () => expect((await prisma.broadcast.findFirstOrThrow()).status).toBe("completed"), { timeout: 10_000 });
    const first = await prisma.broadcast.findFirstOrThrow();
    expect(first).toMatchObject({ messageType: "text", text: "Yangi yil chegirmasi! 🎉", buttonData: null, copyMessageId: post.message!.message_id });
    const toAziz = calls.filter((c) => c.payload.chat_id === AZIZ.id);
    expect(toAziz.map((c) => c.method)).toEqual(["copyMessage"]);
    expect(toAziz[0].payload).toMatchObject({ from_chat_id: ADMIN.id, message_id: post.message!.message_id });
    expect(calls.some((c) => c.method === "forwardMessage")).toBe(false);
    // Nusxa ham /ochir bilan o'chiriladi — xabar raqami saqlangan
    expect(await prisma.broadcastRecipient.count({ where: { broadcastId: first.id, status: "sent", telegramMessageId: { not: null } } })).toBeGreaterThan(0);

    // 2) Izohli rasm, «Qoidalar» tugmasi bilan, qiziqqanlarga
    await send(text("/tarqat", ADMIN), forwarded(ADMIN, { caption: "Qoidalar kitobi", photo: true }));
    calls = [];
    await send(callback("bc:c:qd", ADMIN));
    expect(hasButton(calls.find((c) => c.method === "copyMessage")!, "p:qd")).toBe(true);
    await send(callback("bc:a:i", ADMIN));
    expect(textOf(lastScreen())).toContain("1 kishi");
    calls = [];
    // Haqiqiy Telegram'dagidek boshqa xabardagi tugma (bir xil xabar raqami — takroriy bosish deb hisoblanadi)
    const go = callback("bc:go:i", ADMIN);
    (go.callback_query!.message as { message_id: number }).message_id = 78;
    await send(go);
    await vi.waitFor(async () => expect(await prisma.broadcast.count({ where: { status: "completed" } })).toBe(2), { timeout: 10_000 });
    const photoTo = calls.filter((c) => c.method === "copyMessage" && c.payload.chat_id === AZIZ.id);
    expect(photoTo).toHaveLength(1);
    expect(hasButton(photoTo[0], "p:qd")).toBe(true);
    expect(await prisma.broadcast.findFirstOrThrow({ orderBy: { id: "desc" } })).toMatchObject({ messageType: "photo", text: "Qoidalar kitobi" });
  }, 30_000);

  it("noma'lum buyruq va eskirgan tugma — tushunarli javob", async () => {
    await send(text("/start"), contact("+998901234567"));
    calls = [];
    await send(text("/nimadir"));
    expect(textOf(lastScreen())).toBe(uz.error_unknown_command);
    await send(callback("eski:tugma"));
    expect(answers().at(-1)?.payload).toMatchObject({ text: uz.error_stale_button, show_alert: true });
  });

  it("xato: foydalanuvchiga texnik tafsilotsiz xabar, bot ishlashda davom etadi", async () => {
    await send(text("/start"), contact("+998901234567"));
    calls = [];
    failNextSend = true;
    await send(text("/help"));
    expect(textOf(lastScreen())).toBe(uz.error_generic);
    calls = [];
    await send(text("/help"));
    expect(textOf(lastScreen())).toContain("Yordam");
  });

  it("admin: /admin paneli, statistika; oddiy foydalanuvchiga ruxsat yo'q", async () => {
    await send(text("/admin", ADMIN));
    const home = lastScreen();
    expect(textOf(home)).toContain("Admin panel");
    expect(hasButton(home, "ap:stats")).toBe(true);
    // ADMIN roli super admin bo'limlarini ko'rmaydi
    expect(hasButton(home, "ap:products")).toBe(false);
    expect(hasButton(home, "ap:admins")).toBe(false);

    await send(callback("ap:stats", ADMIN));
    expect(textOf(lastScreen())).toContain("Statistika");

    await send(text("/start"), contact("+998901234567"));
    calls = [];
    await send(callback("ap:stats"));
    expect(answers().at(-1)?.payload.show_alert).toBe(true);
    expect(sent()).toHaveLength(0);
    // Admin tugmasi oddiy foydalanuvchi menyusida yo'q
    await send(text("/start"));
    expect(buttons(sent()[0]).some((b) => b.text === uz.menu_admin)).toBe(false);
  });

  it("cheklangan foydalanuvchi: bir marta ogohlantiriladi, handlerlarga o'tmaydi", async () => {
    await send(text("/start"), contact("+998901234567"));
    await prisma.user.update({ where: { telegramId: BigInt(AZIZ.id) }, data: { isBanned: true } });
    calls = [];
    await send(text("/start"), text(uz.menu_products));
    expect(sent()).toHaveLength(1);
    expect(textOf(sent()[0])).toBe(uz.error_banned);
  });

  it("Yordam: inline tugma bir bosishda bazadagi username'ga, eski xabarlar ham yangilanadi", async () => {
    // Soxta Telegram transformeri createBot dagilardan tashqarida (ichkarisini chaqirmaydi) —
    // tracker uning ustiga qo'yiladi, shunda haqiqiy ishlashdagidek har bir javobni ko'radi
    installSupportButtonTracker(bot.api);
    await send(text("/start"), contact("+998901234567"));
    const urls = (c = lastScreen()) => buttons(c).flatMap((b) => (b.url ? [b.url] : []));
    const helpUrls = async () => {
      calls = [];
      await send(text(uz.menu_help));
      return urls();
    };
    const tracked = async () => {
      await new Promise((r) => setTimeout(r, 50)); // tracker yozuvi fonda
      return prisma.supportButtonMessage.findMany({ orderBy: { messageId: "asc" } });
    };

    await setSetting("support_username", "support");
    expect(await helpUrls()).toEqual(["https://t.me/support"]);
    for (const name of ["new_support", "other_support", "new_support"]) {
      await setSetting("support_username", name);
      expect(await helpUrls()).toEqual([`https://t.me/${name}`]);
    }

    // Katalog va bosh menyudagi "Yordam" — URL tugma (to'g'ridan-to'g'ri profilga)
    calls = [];
    await send(text(uz.menu_products));
    const catalog = lastScreen();
    expect(buttons(catalog).find((b) => b.text === uz.menu_help)?.url).toBe("https://t.me/new_support");
    await send(text("/menu"));
    expect(buttons(lastScreen()).find((b) => b.text === uz.menu_help)?.url).toBe("https://t.me/new_support");

    // Username o'zgardi — fon vazifasi eski xabarlardagi tugmalarni yangisiga almashtiradi
    const before = await tracked();
    expect(before.length).toBeGreaterThan(0);
    // Har xil paytda yuborilgan xabarlar — har biri o'sha paytdagi username bilan
    expect(before.map((m) => m.url)).toEqual(expect.arrayContaining(["https://t.me/support", "https://t.me/other_support", "https://t.me/new_support"]));
    await setSetting("support_username", "latest_support");
    calls = [];
    const n = await syncSupportButtons(bot.api);
    const edits = calls.filter((c) => c.method === "editMessageReplyMarkup");
    expect(n).toBe(before.length);
    expect(edits).toHaveLength(n);
    for (const e of edits) {
      expect(JSON.stringify(e.payload.reply_markup)).toContain("https://t.me/latest_support");
      expect(JSON.stringify(e.payload.reply_markup)).not.toContain("https://t.me/new_support");
    }
    // Boshqa tugmalar (kurslar, navigatsiya) saqlanadi
    expect(Math.max(...edits.map((e) => buttons(e).length))).toBeGreaterThan(1);
    const after = await tracked();
    expect(after).toHaveLength(before.length);
    expect(after.every((m) => m.url === "https://t.me/latest_support")).toBe(true);
    expect(await syncSupportButtons(bot.api)).toBe(0);

    // Sozlanmagan: yaroqsiz havola yasalmaydi, eski tugmalar yordam ekraniga o'tadi
    await setSetting("support_username", null);
    calls = [];
    await syncSupportButtons(bot.api);
    expect(JSON.stringify(calls)).not.toMatch(/t\.me\/(undefined|null|latest_support)/);
    expect(await tracked()).toEqual([]);
    expect(await helpUrls()).toEqual([]);
    expect(textOf(lastScreen())).toContain(uz.support_not_configured);
    await send(text(uz.menu_products));
    expect(buttons(lastScreen()).find((b) => b.text === uz.menu_help)).toMatchObject({ callback_data: "nav:help" });
    calls = [];
    await send(callback("contact"));
    expect(textOf(lastScreen())).toBe(uz.support_not_configured);
  });

  it("eksport: fayl Telegram limitidan katta bo'lsa 2 qismga bo'lib yuboriladi; qism ham sig'masa — panelga yo'naltiradi", async () => {
    await prisma.admin.update({ where: { telegramId: BigInt(ADMIN.id) }, data: { role: "superadmin" } });
    await prisma.user.createMany({ data: [1, 2, 3, 4, 5].map((i) => ({ telegramId: BigInt(7000 + i), firstName: `U${i}` })) });
    const docs = () => calls.filter((c) => c.method === "sendDocument");
    const name = (c: Call) => (c.payload.document as InputFile).filename;

    // Sig'adi — bitta fayl
    calls = [];
    await send(callback("ax:f:a:xlsx", ADMIN));
    expect(docs()).toHaveLength(1);
    expect(name(docs()[0])).toMatch(/^users-[\d-]+\.xlsx$/);
    expect(docs()[0].payload.bytes).toBeGreaterThan(1000);

    // Birinchi urinish 413 — ikki qism
    calls = [];
    tooLargeDocs = 1;
    await send(callback("ax:f:a:xlsx", ADMIN));
    expect(docs().map(name)).toEqual([expect.stringMatching(/\d\.xlsx$/), expect.stringMatching(/-1qism\.xlsx$/), expect.stringMatching(/-2qism\.xlsx$/)]);
    expect(String(docs()[1].payload.caption)).toContain("1-qism (jami 2 ta): 1–3-qatorlar");
    expect(String(docs()[2].payload.caption)).toContain("2-qism (jami 2 ta): 4–6-qatorlar");
    expect(sent().some((c) => textOf(c).includes("2 qismga bo'lib"))).toBe(true);

    // Qism ham sig'masa — veb panel
    calls = [];
    tooLargeDocs = 2;
    await send(callback("ax:f:a:xlsx", ADMIN));
    expect(docs()).toHaveLength(2);
    expect(textOf(lastScreen())).toContain("veb admin paneldan");
    tooLargeDocs = 0;

    // Keyingi eksport bloklanib qolmagan
    calls = [];
    await send(callback("ax:f:a:pdf", ADMIN));
    expect(docs()).toHaveLength(1);
  });

  it("bot tugmalari paneldan o'chiriladi va qayta yoqiladi (har bir ekran alohida)", async () => {
    await send(text("/start"), contact("+998901234567"));
    await setSetting("support_username", "my_support");
    const texts = async (...updates: Update[]) => {
      calls = [];
      await send(...updates);
      return buttons(lastScreen()).map((b) => b.text);
    };

    // Standart holatda hammasi yoqilgan
    expect(await texts(text("/menu"))).toEqual(expect.arrayContaining([uz.menu_products, uz.menu_help]));
    // Tavsifi yo'q kurs kartochkasida ortiqcha bo'sh qator yo'q
    await send(callback("p:qd"));
    expect(textOf(lastScreen())).not.toMatch(/\n{3}/);
    expect(await texts(callback("p:4b"))).toContain(uz.btn_ask);

    expect(await setButtons({ "home.help": false, "product.ask": false, "payment.copy_card": false })).toHaveLength(3);
    // Bosh menyuda «Yordam» yo'q, «Darsliklar» qoladi; katalogdagi «Yordam» alohida boshqariladi
    const home = await texts(text("/menu"));
    expect(home).toContain(uz.menu_products);
    expect(home).not.toContain(uz.menu_help);
    expect(await texts(text(uz.menu_products))).toContain(uz.menu_help);
    // Kurs kartochkasi: «Savol berish» yo'q, «Darslikni olaman» doim bor
    const card = await texts(callback("p:4b"));
    expect(card).toContain(uz.btn_buy);
    expect(card).not.toContain(uz.btn_ask);
    // To'lov: karta nusxalash o'chirilgan, «Savol berish» (payment.ask) yoqilgan
    const pay = await texts(callback("buy:4b"));
    expect(pay).not.toContain(uz.btn_copy_card);
    expect(pay).toContain(uz.btn_ask);

    // Umumiy tugmani boshqa ekranga qo'shish va ekranning o'z tugmasini («Darslikni olaman») o'chirish
    expect(await texts(text(uz.menu_products))).not.toContain(uz.btn_ask);
    await setButtons({ "catalog.ask": true, "catalog.home": false, "product.buy": false, "product.profile": true });
    const catalog = await texts(text(uz.menu_products));
    expect(catalog).toContain(uz.btn_ask);
    expect(catalog).not.toContain(uz.btn_home);
    const noBuy = await texts(callback("p:4b"));
    expect(noBuy).not.toContain(uz.btn_buy);
    expect(noBuy).toEqual(expect.arrayContaining([uz.menu_profile, uz.btn_home]));
    await setButtons({ "product.buy": true });

    // Qayta yoqish; o'zgarmagan qiymat hisobga olinmaydi
    expect(await setButtons({ "home.help": true, "product.ask": false })).toEqual(["home.help: yoqildi"]);
    expect(await texts(text("/menu"))).toContain(uz.menu_help);
    expect(await texts(callback("p:4b"))).not.toContain(uz.btn_ask);
  });

  it("o'chirilgan yoki bo'sh matn: tugmasiz xabar yuborilmaydi, tugmali ekranda 👇, xabar qismi tushib qoladi", async () => {
    await send(text("/start"), contact("+998901234567"));
    // To'lov: faqat sarlavha qoldi — ko'rsatmalar bo'sh, muddat o'chirilgan
    await saveEditableTexts("uz", { payment_step_1: "", payment_step_2: " " });
    await setTextsEnabled("uz", { payment_expires: false, choose_product: false, error_unknown_command: false });
    calls = [];
    await send(callback("buy:4b"));
    const pay = textOf(lastScreen());
    expect(pay).toContain("1 250 000 so'm");
    expect(pay).not.toContain("gacha amal qiladi");
    expect(pay).not.toMatch(/\n{3,}|\n$/);

    // Tugmali ekran: matn o'rniga 👇, tugmalar joyida
    calls = [];
    await send(text(uz.menu_products));
    expect(textOf(lastScreen())).toBe("👇");
    expect(hasButton(lastScreen(), "p:4b")).toBe(true);

    // Qayta yoqilsa — standart matn; bo'sh saqlangan qism ham standartga qaytadi
    await setTextsEnabled("uz", { choose_product: true, payment_step_1: true });
    calls = [];
    await send(text(uz.menu_products));
    expect(textOf(lastScreen())).toBe(uz.choose_product);
    expect(await prisma.text.findUnique({ where: { key_lang: { key: "payment_step_1", lang: "uz" } } })).toBeNull();
  });

  it("Yordam: username ham, panel matni ham bo'sh — standart matn + «sozlanmagan» ogohlantirishi", async () => {
    await send(text("/start"), contact("+998901234567"));
    calls = [];
    await send(text(uz.menu_help));
    expect(textOf(lastScreen())).toBe(`${uz.help}\n\n${uz.support_not_configured}`);
    expect(buttons(lastScreen()).some((b) => b.url)).toBe(false);

    // Username bor — ogohlantirish yo'q, URL tugma bor
    await setSetting("support_username", "my_support");
    calls = [];
    await send(text(uz.menu_help));
    expect(textOf(lastScreen())).toBe(uz.help);
    expect(buttons(lastScreen()).find((b) => b.url)?.url).toBe("https://t.me/my_support");
  });

  it("Yordam xabari va popup matnlari paneldan tahrirlanadi", async () => {
    await send(text("/start"), contact("+998901234567"));
    // Username sozlanmagan bo'lsa ham admin yozgan matn o'zgarishsiz chiqadi
    await setSetting("support_username", null);
    await saveEditableTexts("uz", { help: "📞 <b>Yangi yordam</b> matni", error_stale_button: "Eski tugma, qayta tanlang" });
    calls = [];
    await send(text(uz.menu_help));
    expect(textOf(lastScreen())).toBe("📞 <b>Yangi yordam</b> matni");
    expect(lastScreen().payload.parse_mode).toBe("HTML");
    calls = [];
    await send(callback("eski:tugma"));
    expect(answers().at(-1)?.payload.text).toBe("Eski tugma, qayta tanlang");
    // Oddiy javoblar ham HTML bilan yuboriladi (formatlash ishlaydi)
    await saveEditableTexts("uz", { error_unknown_command: "🤔 <b>Noma'lum</b> buyruq" });
    calls = [];
    await send(text("/nimadir"));
    expect(lastScreen().payload).toMatchObject({ text: "🤔 <b>Noma'lum</b> buyruq", parse_mode: "HTML" });
  });

  it("maintenance: foydalanuvchi to'xtatiladi, admin ishlaydi", async () => {
    await send(text("/start"), contact("+998901234567"));
    await setSetting("maintenance_mode", true);
    calls = [];
    await send(text(uz.menu_products));
    expect(textOf(lastScreen())).toBe(uz.maintenance);
    await send(text("/admin", ADMIN));
    expect(textOf(lastScreen())).toContain("Admin panel");
    await setSetting("maintenance_mode", false);
  });

  it("spam himoyasi: limitdan oshgan update lar tashlanadi, ogohlantirish bir marta", async () => {
    await send(text("/start"), contact("+998901234567"));
    calls = [];
    for (let i = 0; i < 25; i++) await send(text(uz.menu_help));
    const warnings = sent().filter((c) => textOf(c) === uz.error_too_many);
    expect(warnings).toHaveLength(1);
    expect(sent().filter((c) => textOf(c).includes("Yordam")).length).toBeLessThanOrEqual(20);
  });
});
