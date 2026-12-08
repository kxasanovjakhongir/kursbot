import { Composer, InlineKeyboard } from "grammy";
import type { BroadcastAudience } from "@prisma/client";
import type { BotContext } from "../context";
import { label } from "../../i18n";
import { TtlMap } from "../../lib/ttlMap";
import { escapeHtml } from "../../lib/format";
import { can } from "../../services/permissions";
import { audit } from "../../services/events";
import { countRecipients, createBroadcast, enqueueBroadcast, personalize } from "../../services/broadcast";
import { getActiveProduct, listActiveProducts } from "../../services/products";
import { displayCourseName } from "../../services/settings";
import { CB } from "../ui/callbacks";
import { isEscape } from "./lessons";

/**
 * Dumaloq video (krujok) bilan ommaviy xabar ("broadcast.send"): admin botga krujok yuboradi yoki forward qiladi →
 * darslik tanlaydi → matn yozadi → ko'rinishini ko'radi → auditoriya → tasdiq. Mijozga krujok va tugmali matn
 * botning o'z nomidan boradi («forward» yozuvisiz). Yuborish — odatdagi broadcast navbati (panelda tarixi bor).
 */
export const adminNoteBroadcast = new Composer<BotContext>();
const senders = adminNoteBroadcast.chatType("private").filter((ctx) => can(ctx.role, "broadcast.send"));

interface Draft {
  noteFileId: string;
  code?: string;
  text?: string;
}
const drafts = new TtlMap<number, Draft>(60 * 60_000, 100);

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

senders.on("message:video_note", async (ctx) => {
  drafts.set(ctx.from.id, { noteFileId: ctx.message.video_note.file_id });
  const kb = new InlineKeyboard();
  for (const p of await listActiveProducts()) if (!p.deletedAt) kb.text(await displayCourseName(p.title), `bc:c:${p.code}`).row();
  kb.text("❌ Bekor qilish", "bc:x");
  await ctx.reply("⭕️ Dumaloq video qabul qilindi — uni hammaga bot nomidan yuborish mumkin.\n\nOstidagi tugma qaysi darslik videosini ochsin?", {
    reply_markup: kb,
  });
});

senders.callbackQuery(/^bc:c:([A-Za-z0-9_~-]{1,32})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const draft = drafts.get(ctx.from.id);
  const product = await getActiveProduct(ctx.match[1]);
  if (!draft || !product) return void (await ctx.reply("⌛️ Muddati o'tgan — krujokni qaytadan yuboring."));
  drafts.set(ctx.from.id, { noteFileId: draft.noteFileId, code: product.code });
  const sample = /qoida/i.test(product.title)
    ? "{ism}, hali ham kompaniyangizga qonun-qoida joriy qilmagan bo'lsangiz va 22 daqiqalik darsligimizni ko'rmagan bo'lsangiz, pastdagi tugmani bosing 👇"
    : "{ism}, 22 daqiqalik darsligimizni hali ham ko'rmagan bo'lsangiz, pastdagi tugmani bosing 👇";
  await ctx.reply(`✍️ Endi videodan keyin boradigan matnni yozib yuboring.\n\nMatnda <b>{ism}</b> deb yozsangiz, har kimga o'z ismi chiqadi.\n\nNamuna (ustiga bossangiz nusxalanadi):\n<code>${escapeHtml(sample)}</code>`, {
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
  if (!product) return void (await ctx.reply("⌛️ Darslik topilmadi — krujokni qaytadan yuboring."));
  if (text.length > TEXT_MAX) return void (await ctx.reply(`Matn juda uzun (ko'pi bilan ${TEXT_MAX} belgi).`, { reply_markup: cancelKb() }));
  drafts.set(ctx.from.id, { ...draft, text });

  // Mijoz ko'radigan ko'rinishning aynan o'zi
  await ctx.replyWithVideoNote(draft.noteFileId);
  await ctx.reply(personalize(text, ctx.user!), { reply_markup: new InlineKeyboard().text(label("uz", "btn_watch_video"), CB.product(draft.code)) });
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
  if (!product) return void (await ctx.reply("⌛️ Muddati o'tgan — krujokni qaytadan yuboring."));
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
  if (!product) return void (await ctx.reply("⌛️ Darslik topilmadi — krujokni qaytadan yuboring."));
  const { broadcast } = await createBroadcast(ctx.api, {
    messageType: "text",
    text: draft.text,
    audience,
    recipients: [],
    productId: product.id,
    idempotencyKey: `bot:${ctx.from.id}:${ctx.callbackQuery.message?.message_id ?? ctx.callbackQuery.id}`,
    createdById: null,
    media: null,
    videoNoteId: draft.noteFileId,
    button: { text: label("uz", "btn_watch_video"), data: CB.product(draft.code) },
  });
  await audit(ctx.admin?.id ?? null, "note_broadcast", "broadcast", broadcast.id, null, { audience, total: broadcast.total });
  enqueueBroadcast(ctx.api);
  await ctx.reply(`✅ Yuborish boshlandi: ${broadcast.total} kishi (#${broadcast.id}).\nNatija: kursbot.uz → Broadcast tarixi.`);
});

senders.callbackQuery("bc:x", async (ctx) => {
  await ctx.answerCallbackQuery();
  drafts.take(ctx.from.id);
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  await ctx.reply("❌ Bekor qilindi.");
});
