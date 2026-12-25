import { Composer, InlineKeyboard } from "grammy";
import type { BroadcastAudience } from "@prisma/client";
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
 * Video bilan ommaviy xabar ("broadcast.send"). Admin botga dumaloq video (krujok) yoki oddiy video yuboradi
 * (yoki forward qiladi) → ostidagi tugma qaysi darslikni ochishini tanlaydi → matn yozadi → ko'rinishini ko'radi →
 * auditoriya → tasdiq. Mijozga video va tugmali matn botning o'z nomidan boradi («forward» yozuvisiz).
 * Yuborish — odatdagi broadcast navbati (panelda tarixi bor).
 *
 * Krujok o'zi aniq — darrov qabul qilinadi. Oddiy videoni esa bot darslar va tanishtiruv videosi uchun ham qabul
 * qiladi, shuning uchun u faqat «📣 Xabar tarqatish» tugmasi yoki /tarqat bosilgandan keyin tarqatishga olinadi.
 */
export const adminNoteBroadcast = new Composer<BotContext>();
export const adminVideoIntake = new Composer<BotContext>();
const filterSender = (ctx: BotContext) => can(ctx.role, "broadcast.send");
const senders = adminNoteBroadcast.chatType("private").filter(filterSender);
const intake = adminVideoIntake.chatType("private").filter(filterSender);

interface Draft {
  /** note — dumaloq video (alohida xabar), video — oddiy video (matn uning izohi) */
  kind: "note" | "video";
  fileId: string;
  code?: string;
  text?: string;
}
const drafts = new TtlMap<number, Draft>(60 * 60_000, 100);
/** «Xabar tarqatish» bosilgan adminlar: keyingi yuborgan oddiy videosi tarqatishga olinadi */
const armed = new TtlMap<number, true>(10 * 60_000, 100);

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
const count = async (key: AudienceKey, productId: number) => (await countRecipients({ audience: AUDIENCES[key].audience, recipients: [], productId })).count;
const textMax = (d: Draft) => (d.kind === "video" ? CAPTION_MAX : TEXT_MAX);

async function askVideo(ctx: BotContext): Promise<void> {
  armed.set(ctx.from!.id, true);
  drafts.take(ctx.from!.id);
  await clearLessonFlow(ctx.from!.id);
  await ctx.reply(
    "📣 <b>Xabar tarqatish</b>\n\nVideoni shu chatga yuboring yoki Telegramdagi videoni forward qiling — <b>oddiy video</b> ham, <b>dumaloq video</b> ham bo'ladi.\n\n" +
      "Keyin ostidagi tugma qaysi darslikni ochishini, matnni va kimga yuborilishini tanlaysiz. Mijozga hammasi botdan keladi (forward yozuvisiz).",
    { parse_mode: "HTML", reply_markup: cancelKb() },
  );
}

intake.callbackQuery(CB.adminBroadcast, async (ctx) => {
  await ctx.answerCallbackQuery();
  await askVideo(ctx);
});
intake.command("tarqat", askVideo);

// Oddiy video: faqat «Xabar tarqatish» yoqilgan bo'lsa (aks holda — darslar / tanishtiruv videosi oqimi)
intake.on("message:video", async (ctx, next) => {
  if (!armed.take(ctx.from.id)) return next();
  await startDraft(ctx, { kind: "video", fileId: ctx.message.video.file_id });
});

// Boshqa xabar (matn, rasm, boshqa buyruq) yuborilsa — yoqilgan holat o'chadi: keyingi darslik videosi tasodifan tarqatilmaydi
intake.on("message", async (ctx, next) => {
  armed.delete(ctx.from.id);
  return next();
});

async function startDraft(ctx: BotContext, draft: Draft): Promise<void> {
  drafts.set(ctx.from!.id, draft);
  const kb = new InlineKeyboard();
  for (const p of await listActiveProducts()) if (!p.deletedAt) kb.text(await displayCourseName(p.title), `bc:c:${p.code}`).row();
  kb.text("❌ Bekor qilish", "bc:x");
  const what = draft.kind === "note" ? "⭕️ Dumaloq video" : "🎬 Video";
  await ctx.reply(`${what} qabul qilindi — uni hammaga bot nomidan yuborish mumkin.\n\nOstidagi tugma qaysi darslik videosini ochsin?`, { reply_markup: kb });
}

senders.on("message:video_note", async (ctx) => {
  armed.take(ctx.from.id);
  await startDraft(ctx, { kind: "note", fileId: ctx.message.video_note.file_id });
});

senders.callbackQuery(/^bc:c:([A-Za-z0-9_~-]{1,32})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const draft = drafts.get(ctx.from.id);
  const product = await getActiveProduct(ctx.match[1]);
  if (!draft || !product) return void (await ctx.reply("⌛️ Muddati o'tgan — videoni qaytadan yuboring."));
  drafts.set(ctx.from.id, { kind: draft.kind, fileId: draft.fileId, code: product.code });
  const sample = /qoida/i.test(product.title)
    ? "{ism}, hali ham kompaniyangizga qonun-qoida joriy qilmagan bo'lsangiz va 22 daqiqalik darsligimizni ko'rmagan bo'lsangiz, pastdagi tugmani bosing 👇"
    : "{ism}, 22 daqiqalik darsligimizni hali ham ko'rmagan bo'lsangiz, pastdagi tugmani bosing 👇";
  const where = draft.kind === "video" ? "videoning ostiga (izoh sifatida, ko'pi bilan 900 belgi)" : "videodan keyin";
  await ctx.reply(`✍️ Endi ${where} boradigan matnni yozib yuboring.\n\nMatnda <b>{ism}</b> deb yozsangiz, har kimga o'z ismi chiqadi.\n\nNamuna (ustiga bossangiz nusxalanadi):\n<code>${escapeHtml(sample)}</code>`, {
    parse_mode: "HTML",
    reply_markup: cancelKb(),
  });
});

senders.on("message:text", async (ctx, next) => {
  const draft = drafts.get(ctx.from.id);
  if (!draft?.code) return next();
  const text = ctx.message.text.trim();
  if (isEscape(text)) {
    // Buyruq yoki menyu tugmasi — qoralama bekor qilinadi
    drafts.take(ctx.from.id);
    return next();
  }
  const product = await getActiveProduct(draft.code);
  if (!product) return void (await ctx.reply("⌛️ Darslik topilmadi — videoni qaytadan yuboring."));
  const max = textMax(draft);
  if (text.length > max) {
    const hint = draft.kind === "video" ? " (Telegram video izohini shuncha belgi bilan cheklaydi)" : "";
    return void (await ctx.reply(`Matn juda uzun (ko'pi bilan ${max} belgi)${hint}. Qisqartirib qayta yozing.`, { reply_markup: cancelKb() }));
  }
  drafts.set(ctx.from.id, { ...draft, text });

  // Mijoz ko'radigan ko'rinishning aynan o'zi
  const button = new InlineKeyboard().text(label("uz", "btn_watch_video"), CB.product(draft.code));
  if (draft.kind === "video") {
    await ctx.replyWithVideo(draft.fileId, { caption: personalize(text, ctx.user!), reply_markup: button, supports_streaming: true });
  } else {
    await ctx.replyWithVideoNote(draft.fileId);
    await ctx.reply(personalize(text, ctx.user!), { reply_markup: button });
  }
  const kb = new InlineKeyboard();
  for (const key of Object.keys(AUDIENCES) as AudienceKey[]) kb.text(`${AUDIENCES[key].label} (${await count(key, product.id)})`, `bc:a:${key}`).row();
  kb.text("❌ Bekor qilish", "bc:x");
  await ctx.reply("👆 Odamlarga shunday boradi ({ism} o'rnida har kimning o'z ismi chiqadi).\n\nKimga yuboramiz? (Matnni o'zgartirish uchun yangisini yozib yuboring.)", { reply_markup: kb });
});

senders.callbackQuery(/^bc:a:(i|n|a)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const key = ctx.match[1] as AudienceKey;
  const draft = drafts.get(ctx.from.id);
  const product = draft?.text && draft.code ? await getActiveProduct(draft.code) : null;
  if (!product) return void (await ctx.reply("⌛️ Muddati o'tgan — videoni qaytadan yuboring."));
  const name = key === "i" ? ` («${await displayCourseName(product.title)}»)` : "";
  await ctx.reply(`${AUDIENCES[key].label}${name}: ${await count(key, product.id)} kishi.\n\nYuborilsinmi? Yuborilgan xabarni qaytarib bo'lmaydi.`, {
    reply_markup: new InlineKeyboard().text("✅ Ha, yubor", `bc:go:${key}`).text("❌ Yo'q", "bc:x"),
  });
});

senders.callbackQuery(/^bc:go:(i|n|a)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const { audience } = AUDIENCES[ctx.match[1] as AudienceKey];
  // Qoralama darhol olinadi — tugma ikki marta bosilsa ham bir marta yuboriladi
  const draft = drafts.take(ctx.from.id);
  if (!draft?.text || !draft.code) return void (await ctx.reply("⌛️ Allaqachon yuborilgan yoki muddati o'tgan."));
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  const product = await getActiveProduct(draft.code);
  if (!product) return void (await ctx.reply("⌛️ Darslik topilmadi — videoni qaytadan yuboring."));
  const button = { text: label("uz", "btn_watch_video"), data: CB.product(draft.code) };
  const { broadcast } = await createBroadcast(ctx.api, {
    // Oddiy video: bitta xabar (video + izoh + tugma); krujok: krujok, keyin tugmali matn
    messageType: draft.kind === "video" ? "video" : "text",
    text: draft.text,
    audience,
    recipients: [],
    productId: product.id,
    idempotencyKey: `bot:${ctx.from.id}:${ctx.callbackQuery.message?.message_id ?? ctx.callbackQuery.id}`,
    createdById: null,
    media: null,
    fileId: draft.kind === "video" ? draft.fileId : null,
    videoNoteId: draft.kind === "note" ? draft.fileId : null,
    button,
  });
  await audit(ctx.admin?.id ?? null, draft.kind === "video" ? "video_broadcast" : "note_broadcast", "broadcast", broadcast.id, null, { audience, total: broadcast.total });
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

const TYPE_LABEL: Record<string, string> = { video: "🎬 video", photo: "🖼 rasm", text: "💬 matn", document: "📄 fayl" };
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
