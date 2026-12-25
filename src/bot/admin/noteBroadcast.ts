import { Composer, InlineKeyboard } from "grammy";
import type { Message } from "grammy/types";
import type { BroadcastAudience, MessageType } from "@prisma/client";
import type { BotContext } from "../context";
import { label } from "../../i18n";
import { TtlMap } from "../../lib/ttlMap";
import { escapeHtml, formatDateTime } from "../../lib/format";
import { prisma } from "../../db";
import { logger } from "../../lib/logger";
import { can } from "../../services/permissions";
import { audit } from "../../services/events";
import { BroadcastInputError, countRecipients, createBroadcast, enqueueBroadcast, personalize, recallBroadcast } from "../../services/broadcast";
import { getActiveProduct, listActiveProducts } from "../../services/products";
import { displayCourseName } from "../../services/settings";
import { CB } from "../ui/callbacks";
import { clearLessonFlow, isEscape } from "./lessons";

/**
 * Botdan ommaviy xabar ("broadcast.send"). Admin «📣 Xabar tarqatish» (yoki /tarqat) bosadi va botga istalgan xabarni
 * yuboradi yoki forward qiladi → ostiga darslik tugmasi (yoki tugmasiz) → ko'rinishini ko'radi → auditoriya → tasdiq.
 * Mijozga hammasi botning o'z nomidan boradi («forward» yozuvisiz). Yuborish — odatdagi broadcast navbati.
 *
 * - dumaloq video (krujok) — keyin matn yoziladi, krujok va tugmali matn alohida boradi ({ism} bilan);
 * - izohsiz oddiy video — keyin matn yoziladi, u video izohiga tushadi ({ism} bilan);
 * - boshqa har qanday xabar (matn, rasm, izohli video, fayl, ovoz, kanal posti) — aynan nusxasi boradi (copyMessage).
 *
 * Krujokni «Xabar tarqatish»siz ham yuborsa bo'ladi. Qolganlari faqat shu tugmadan keyin olinadi: aks holda video
 * darslar oqimiga, rasm chek oqimiga, matn odatdagi menyuga tegishli.
 */
export const adminNoteBroadcast = new Composer<BotContext>();
export const adminVideoIntake = new Composer<BotContext>();
const filterSender = (ctx: BotContext) => can(ctx.role, "broadcast.send");
const senders = adminNoteBroadcast.chatType("private").filter(filterSender);
const intake = adminVideoIntake.chatType("private").filter(filterSender);

interface Draft {
  /** note — krujok + alohida matn; video — izohsiz video, matn izohga; copy — xabarning aynan nusxasi */
  kind: "note" | "video" | "copy";
  fileId?: string;
  /** copy: manba chat va xabar */
  chatId?: number;
  messageId?: number;
  messageType?: MessageType;
  /** copy: panel tarixida ko'rinadigan matn (izoh) */
  preview?: string | null;
  /** Tugma ochadigan darslik; null — tugmasiz; undefined — hali tanlanmagan */
  code?: string | null;
  text?: string;
  /** Ko'rinish ko'rsatildi — auditoriya tanlash mumkin */
  ready?: boolean;
}
const drafts = new TtlMap<number, Draft>(60 * 60_000, 100);
/** «Xabar tarqatish» bosilgan adminlar: keyingi yuborgan xabari tarqatishga olinadi */
const armed = new TtlMap<number, true>(10 * 60_000, 100);
/** Albom bir nechta update bo'lib keladi — ogohlantirish bir marta */
const albumWarned = new TtlMap<string, true>(60_000, 100);

/** Telegram izohi 1024 belgigacha; {ism} o'rniga ism qo'yilganda ham sig'sin */
const CAPTION_MAX = 900;
const TEXT_MAX = 3500;
const AUDIENCES: Record<"i" | "n" | "a", { audience: BroadcastAudience; label: string }> = {
  i: { audience: "interested", label: "🎯 Shu darslikka qiziqqanlar" },
  n: { audience: "non_buyers", label: "🕐 Hali sotib olmaganlar" },
  a: { audience: "active", label: "👥 Umumiy (hammaga)" },
};
type AudienceKey = keyof typeof AUDIENCES;

const cancelKb = () => new InlineKeyboard().text("❌ Bekor qilish", "bc:x");
/** Auditoriya soni; «qiziqqanlar» tanlangan darslik bo'yicha hisoblanadi */
const count = async (key: AudienceKey, productId: number | null) => (await countRecipients({ audience: AUDIENCES[key].audience, recipients: [], productId })).count;
const textMax = (d: Draft) => (d.kind === "video" ? CAPTION_MAX : TEXT_MAX);
const watchButton = (code: string | null | undefined) => (code ? new InlineKeyboard().text(label("uz", "btn_watch_video"), CB.product(code)) : undefined);

function typeOf(msg: Message): MessageType {
  if (msg.text !== undefined) return "text";
  if (msg.photo) return "photo";
  if (msg.video) return "video";
  if (msg.document) return "document";
  return "other";
}

async function askMessage(ctx: BotContext): Promise<void> {
  armed.set(ctx.from!.id, true);
  drafts.take(ctx.from!.id);
  await clearLessonFlow(ctx.from!.id);
  await ctx.reply(
    "📣 <b>Xabar tarqatish</b>\n\nXabarni shu chatga yuboring yoki Telegramdan <b>forward</b> qiling: matn, rasm, video, krujok, fayl, ovozli xabar, kanal posti — istalgani.\n\n" +
      "• Matnli xabar, rasm, izohli video — <b>aynan o'zidek</b> boradi.\n" +
      "• Izohsiz video yoki krujok — matnni keyin yozasiz ({ism} bilan).\n\n" +
      "Keyin ostiga darslik tugmasi qo'shish va kimga yuborishni tanlaysiz. Mijozga hammasi botdan keladi, «forward» yozuvisiz.",
    { parse_mode: "HTML", reply_markup: cancelKb() },
  );
}

intake.callbackQuery(CB.adminBroadcast, async (ctx) => {
  await ctx.answerCallbackQuery();
  await askMessage(ctx);
});
intake.command("tarqat", askMessage);

// «Xabar tarqatish» yoqilgan bo'lsa — keyingi xabar (har qanday turdagi) tarqatishga olinadi
intake.on("message", async (ctx, next) => {
  const id = ctx.from.id;
  if (!armed.has(id)) return next();
  const msg = ctx.message;
  // Buyruq yoki menyu tugmasi — tarqatish bekor, xabar odatdagidek ishlanadi
  if (msg.text !== undefined && !msg.forward_origin && isEscape(msg.text.trim())) {
    armed.delete(id);
    return next();
  }
  if (msg.media_group_id) {
    if (!albumWarned.has(msg.media_group_id)) {
      albumWarned.set(msg.media_group_id, true);
      await ctx.reply("🖼 Albom (bir nechta rasm yoki video birga) hozircha tarqatilmaydi. Bitta rasm yoki videoni yuboring.", { reply_markup: cancelKb() });
    }
    return;
  }
  armed.delete(id);
  if (msg.video_note) return startDraft(ctx, { kind: "note", fileId: msg.video_note.file_id });
  if (msg.video && !msg.caption) return startDraft(ctx, { kind: "video", fileId: msg.video.file_id });
  const preview = (msg.text ?? msg.caption ?? "").trim().slice(0, 1000) || null;
  await startDraft(ctx, { kind: "copy", chatId: msg.chat.id, messageId: msg.message_id, messageType: typeOf(msg), preview });
});

async function startDraft(ctx: BotContext, draft: Draft): Promise<void> {
  drafts.set(ctx.from!.id, draft);
  const kb = new InlineKeyboard();
  for (const p of await listActiveProducts()) if (!p.deletedAt) kb.text(await displayCourseName(p.title), `bc:c:${p.code}`).row();
  kb.text("➖ Tugmasiz", "bc:c:-").row();
  kb.text("❌ Bekor qilish", "bc:x");
  const what =
    draft.kind === "note"
      ? "⭕️ Dumaloq video qabul qilindi."
      : draft.kind === "video"
        ? "🎬 Video qabul qilindi."
        : "✉️ Xabar qabul qilindi — u aynan shunday, botning o'z nomidan (forward yozuvisiz) boradi.";
  await ctx.reply(`${what}\n\nOstiga qaysi darslik videosini ochadigan tugma qo'yamiz?`, { reply_markup: kb });
}

// Krujok «Xabar tarqatish»siz ham qabul qilinadi (u darslar oqimiga tegishli emas)
senders.on("message:video_note", async (ctx) => {
  armed.take(ctx.from.id);
  await startDraft(ctx, { kind: "note", fileId: ctx.message.video_note.file_id });
});

senders.callbackQuery(/^bc:c:([A-Za-z0-9_~-]{1,32})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const draft = drafts.get(ctx.from.id);
  const none = ctx.match[1] === "-";
  const product = none ? null : await getActiveProduct(ctx.match[1]);
  if (!draft || (!none && !product)) return void (await ctx.reply("⌛️ Muddati o'tgan — xabarni qaytadan yuboring."));
  const code = product?.code ?? null;
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  if (draft.kind === "copy") {
    const updated = { ...draft, code, ready: true };
    drafts.set(ctx.from.id, updated);
    return showPreview(ctx, updated, product?.id ?? null);
  }
  drafts.set(ctx.from.id, { kind: draft.kind, fileId: draft.fileId, code });
  const sample = !product
    ? "{ism}, ..."
    : /qoida/i.test(product.title)
      ? "{ism}, hali ham kompaniyangizga qonun-qoida joriy qilmagan bo'lsangiz va 22 daqiqalik darsligimizni ko'rmagan bo'lsangiz, pastdagi tugmani bosing 👇"
      : "{ism}, 22 daqiqalik darsligimizni hali ham ko'rmagan bo'lsangiz, pastdagi tugmani bosing 👇";
  const where = draft.kind === "video" ? "videoning ostiga (izoh sifatida, ko'pi bilan 900 belgi)" : "videodan keyin";
  await ctx.reply(`✍️ Endi ${where} boradigan matnni yozib yuboring.\n\nMatnda <b>{ism}</b> deb yozsangiz, har kimga o'z ismi chiqadi.\n\nNamuna (ustiga bossangiz nusxalanadi):\n<code>${escapeHtml(sample)}</code>`, {
    parse_mode: "HTML",
    reply_markup: cancelKb(),
  });
});

/** Mijoz ko'radigan ko'rinishning aynan o'zi, keyin auditoriya tanlash */
async function showPreview(ctx: BotContext, draft: Draft, productId: number | null): Promise<void> {
  const kb = watchButton(draft.code);
  if (draft.kind === "copy") {
    try {
      await ctx.api.copyMessage(ctx.chat!.id, draft.chatId!, draft.messageId!, kb ? { reply_markup: kb } : undefined);
    } catch (err) {
      drafts.take(ctx.from!.id);
      logger.warn({ err }, "tarqatish: xabarni nusxalab bo'lmadi");
      return void (await ctx.reply("❗️ Bu turdagi xabarni nusxalab bo'lmaydi (masalan, hikoya yoki himoyalangan kanal posti). Boshqa xabar yuboring: /tarqat"));
    }
  } else if (draft.kind === "video") {
    await ctx.replyWithVideo(draft.fileId!, { caption: personalize(draft.text ?? "", ctx.user!), reply_markup: kb, supports_streaming: true });
  } else {
    await ctx.replyWithVideoNote(draft.fileId!);
    await ctx.reply(personalize(draft.text ?? "", ctx.user!), { reply_markup: kb });
  }
  const keys: AudienceKey[] = draft.code ? ["i", "n", "a"] : ["n", "a"];
  const audKb = new InlineKeyboard();
  for (const key of keys) audKb.text(`${AUDIENCES[key].label} (${await count(key, productId)})`, `bc:a:${key}`).row();
  audKb.text("❌ Bekor qilish", "bc:x");
  const hint =
    draft.kind === "copy"
      ? "👆 Odamlarga aynan shunday boradi.\n\nKimga yuboramiz?\n\n⚠️ Yuborish tugaguncha bu chatdagi asl xabarni o'chirmang."
      : "👆 Odamlarga shunday boradi ({ism} o'rnida har kimning o'z ismi chiqadi).\n\nKimga yuboramiz? (Matnni o'zgartirish uchun yangisini yozib yuboring.)";
  await ctx.reply(hint, { reply_markup: audKb });
}

senders.on("message:text", async (ctx, next) => {
  const draft = drafts.get(ctx.from.id);
  // Faqat krujok / izohsiz video matni kutilayotganda (darslik tanlangan yoki «tugmasiz»)
  if (!draft || draft.kind === "copy" || draft.code === undefined) return next();
  const text = ctx.message.text.trim();
  if (isEscape(text)) {
    // Buyruq yoki menyu tugmasi — qoralama bekor qilinadi
    drafts.take(ctx.from.id);
    return next();
  }
  const product = draft.code ? await getActiveProduct(draft.code) : null;
  if (draft.code && !product) return void (await ctx.reply("⌛️ Darslik topilmadi — xabarni qaytadan yuboring."));
  const max = textMax(draft);
  if (text.length > max) {
    const hint = draft.kind === "video" ? " (Telegram video izohini shuncha belgi bilan cheklaydi)" : "";
    return void (await ctx.reply(`Matn juda uzun (ko'pi bilan ${max} belgi)${hint}. Qisqartirib qayta yozing.`, { reply_markup: cancelKb() }));
  }
  const updated = { ...draft, text, ready: true };
  drafts.set(ctx.from.id, updated);
  await showPreview(ctx, updated, product?.id ?? null);
});

/** Tayyor qoralama va (tugma bo'lsa) uning darsligi; muddati o'tgan bo'lsa null */
async function readyDraft(draft: Draft | undefined): Promise<{ draft: Draft; productId: number | null; title: string | null } | null> {
  if (!draft?.ready) return null;
  if (!draft.code) return { draft, productId: null, title: null };
  const product = await getActiveProduct(draft.code);
  return product ? { draft, productId: product.id, title: product.title } : null;
}

senders.callbackQuery(/^bc:a:(i|n|a)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const key = ctx.match[1] as AudienceKey;
  const r = await readyDraft(drafts.get(ctx.from.id));
  if (!r || (key === "i" && !r.productId)) return void (await ctx.reply("⌛️ Muddati o'tgan — xabarni qaytadan yuboring: /tarqat"));
  const name = key === "i" && r.title ? ` («${await displayCourseName(r.title)}»)` : "";
  await ctx.reply(`${AUDIENCES[key].label}${name}: ${await count(key, r.productId)} kishi.\n\nYuborilsinmi? Xato bo'lsa, keyin /ochir bilan hammadan o'chirish mumkin.`, {
    reply_markup: new InlineKeyboard().text("✅ Ha, yubor", `bc:go:${key}`).text("❌ Yo'q", "bc:x"),
  });
});

senders.callbackQuery(/^bc:go:(i|n|a)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const key = ctx.match[1] as AudienceKey;
  const { audience } = AUDIENCES[key];
  // Qoralama darhol olinadi — tugma ikki marta bosilsa ham bir marta yuboriladi
  const r = await readyDraft(drafts.take(ctx.from.id));
  if (!r || (key === "i" && !r.productId)) return void (await ctx.reply("⌛️ Allaqachon yuborilgan yoki muddati o'tgan."));
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  const { draft } = r;
  const { broadcast } = await createBroadcast(ctx.api, {
    // Nusxa: aynan o'sha xabar; oddiy video: video + izoh + tugma; krujok: krujok, keyin tugmali matn
    messageType: draft.kind === "copy" ? (draft.messageType ?? "other") : draft.kind === "video" ? "video" : "text",
    text: draft.kind === "copy" ? (draft.preview ?? null) : (draft.text ?? null),
    audience,
    recipients: [],
    productId: r.productId,
    idempotencyKey: `bot:${ctx.from.id}:${ctx.callbackQuery.message?.message_id ?? ctx.callbackQuery.id}`,
    createdById: null,
    media: null,
    fileId: draft.kind === "video" ? draft.fileId : null,
    videoNoteId: draft.kind === "note" ? draft.fileId : null,
    copy: draft.kind === "copy" ? { chatId: draft.chatId!, messageId: draft.messageId! } : null,
    button: draft.code ? { text: label("uz", "btn_watch_video"), data: CB.product(draft.code) } : null,
  });
  await audit(ctx.admin?.id ?? null, `${draft.kind}_broadcast`, "broadcast", broadcast.id, null, { audience, total: broadcast.total });
  enqueueBroadcast(ctx.api);
  await ctx.reply(`✅ Yuborish boshlandi: ${broadcast.total} kishi (#${broadcast.id}).\nNatija: kursbot.uz → Broadcast tarixi.\nXato yuborgan bo'lsangiz — /ochir (hammadan o'chirib tashlaydi).`);
});

// «❌ Bekor qilish» — «Xabar tarqatish» yoqilgan bo'lsa ham o'chadi
senders.callbackQuery("bc:x", async (ctx) => {
  await ctx.answerCallbackQuery();
  drafts.take(ctx.from.id);
  armed.take(ctx.from.id);
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  await ctx.reply("❌ Bekor qilindi.");
});

// ---------- Xato yuborilgan xabarni hammadan o'chirish ----------

const TYPE_LABEL: Record<string, string> = { video: "🎬 video", photo: "🖼 rasm", text: "💬 matn", document: "📄 fayl", other: "✉️ xabar" };
const recalling = new Set<number>();

async function describe(id: number): Promise<{ line: string; deletable: number } | null> {
  const b = await prisma.broadcast.findUnique({ where: { id } });
  if (!b) return null;
  const deletable = await prisma.broadcastRecipient.count({ where: { broadcastId: id, status: "sent", telegramMessageId: { not: null } } });
  const type = b.videoNoteId ? "⭕️ krujok + matn" : (TYPE_LABEL[b.messageType] ?? b.messageType);
  const text = b.text ? ` «${escapeHtml(b.text.replace(/\s+/g, " ").slice(0, 40))}»` : "";
  return { line: `#${b.id} · ${type} · ${formatDateTime(b.createdAt)}${text}`, deletable };
}

// /ochir — oxirgi yuborilganlar ro'yxati; /ochir 9 — to'g'ridan-to'g'ri tasdiqlashga
senders.command("ochir", async (ctx) => {
  const arg = Number(String(ctx.match ?? "").replace("#", "").trim());
  if (Number.isInteger(arg) && arg > 0) return confirmRecall(ctx, arg);
  const last = await prisma.broadcast.findMany({ where: { status: { in: ["completed", "failed"] } }, orderBy: { id: "desc" }, take: 6, select: { id: true } });
  const kb = new InlineKeyboard();
  const lines: string[] = [];
  for (const { id } of last) {
    const d = await describe(id);
    if (!d || d.deletable === 0) continue;
    lines.push(`${d.line} — ${d.deletable} kishida`);
    kb.text(`🗑 #${id}`, `bc:r:${id}`).row();
  }
  if (lines.length === 0) return void (await ctx.reply("O'chiriladigan yuborilgan xabar topilmadi."));
  kb.text("❌ Yopish", "bc:x");
  await ctx.reply(`🗑 <b>Qaysi xabarni hammadan o'chiramiz?</b>\n\n${lines.join("\n")}\n\nO'chirmoqchi bo'lganingiz raqamini bosing.`, { parse_mode: "HTML", reply_markup: kb });
});

async function confirmRecall(ctx: BotContext, id: number): Promise<void> {
  const d = await describe(id);
  if (!d) return void (await ctx.reply("Bunday xabar topilmadi."));
  if (d.deletable === 0) return void (await ctx.reply(`${d.line}\n\nBu xabar o'chiriladigan chatlar qolmagan (allaqachon o'chirilgan yoki hech kimga yetmagan).`, { parse_mode: "HTML" }));
  await ctx.reply(`🗑 ${d.line}\n\n<b>${d.deletable}</b> kishining chatidan o'chiriladi. Qaytarib bo'lmaydi.\n\nO'chirilsinmi?`, {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard().text("✅ Ha, o'chir", `bc:rd:${id}`).text("❌ Yo'q", "bc:x"),
  });
}

senders.callbackQuery(/^bc:r:(\d{1,9})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await confirmRecall(ctx, Number(ctx.match[1]));
});

senders.callbackQuery(/^bc:rd:(\d{1,9})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = Number(ctx.match[1]);
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  // Tugma ikki marta bosilsa ham bir vaqtda faqat bitta o'chirish ishlaydi
  if (recalling.has(id)) return void (await ctx.reply("⏳ Bu xabar hozir o'chirilyapti."));
  recalling.add(id);
  const chatId = ctx.chat!.id;
  const adminId = ctx.admin?.id ?? null;
  await ctx.reply("🗑 O'chirish boshlandi. Odamlar ko'p bo'lsa, bir necha daqiqa ketadi — tugagach xabar beraman.");
  void recallBroadcast(ctx.api, id)
    .then(async (r) => {
      await audit(adminId, "broadcast_recall", "broadcast", id, null, { ...r });
      const left = r.failed ? `\n⚠️ ${r.failed} ta chatdan o'chmadi (masalan, botni bloklagan). Buyruqni qayta bersangiz, ularga yana urinadi.` : "";
      await ctx.api.sendMessage(chatId, `✅ #${id}: ${r.deleted} ta chatdan o'chirildi.${left}`);
    })
    .catch(async (err) => {
      logger.error({ err, broadcastId: id }, "broadcastni o'chirishda xato");
      const msg = err instanceof BroadcastInputError ? err.message : "Kutilmagan xato — keyinroq qayta urinib ko'ring.";
      await ctx.api.sendMessage(chatId, `❗️ ${msg}`).catch(() => undefined);
    })
    .finally(() => recalling.delete(id));
});
