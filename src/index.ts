import 'dotenv/config';
import { Telegraf, Markup, Context, session } from "telegraf";
import {
  getEmployeeByTgId,
  getLists,
  getEmployees,
  getEmployeesByCity,
  getForemanByCity,
  findClientByPhone,
  getAddressesByPhone,
  getWorkCategories,
  searchWorks,
  getWorksByCategory,
  getMaterials,
  getOrders,
  getOrdersForEmployee,
  filterOrdersForEmployee,
  filterEditableOrdersForEmployee,
  getOrderDateStatusesForEmployee,
  getEditableOrderDateStatusesForEmployee,
  computeWarehouseFifoCost,
  getProrabExpenseArticles,
  appendOperationByHeader,
  getOrderByNumber,
  createOrder,
  updateOrder,
  loadOrderDraft,
  getOrdersByExecutionDate,
  getTransportRows,
  getShopRows,
  getWorkPercents,
  getHiredPercent,
  updateOrderField,
  getOrderResponsible,
  getEmployeeByName,
  getStockMaterialNames,
  normalizeDateField,
  normalizeNumber,
  getAllOrders,
  markOrderNotified,
  isOrderBeingEdited,
  setOrderEditingFlag,
  backfillNotifiedColumn,
  getCityForPhoneAddress,
} from "./sheets.js";
import { transcribeVoice, extractOrderDraft, aiEnabled } from "./ai.js";
import { uploadReceipt, yandexEnabled, sanitizeFilename } from "./yandexDisk.js";

interface SessionData {
  step?: string;
  employee?: Record<string, string>;
  draft?: any;
  worksTemp?: any;
  materialsTemp?: any;
  salaryTemp?: any;
  opsTemp?: any;
  messageIds?: number[];
  _worksList?: Record<string, string>[];
  _empList?: Record<string, string>[];
  _materialsList?: Record<string, string>[];
  _addressList?: string[];
  _addressRows?: Record<string, string>[];
  _sourceList?: string[];
  _respList?: string[];
  _respLabels?: string[];
  _suggestedForeman?: string;
  _editingWorkPriceIdx?: number;
  _editingMatPriceIdx?: number;
  _editingMatCostIdx?: number;
  _reassignOrderNum?: string;
  _reassignList?: Array<{name: string; role: string; tgId: string}>;
  _cityList?: string[];
  _catList?: string[];
  _shopList?: string[];
  _shopDiscounts?: string[];
  _transportList?: Array<{transport: string; fix: string; rate: string}>;
  _accountList?: string[];
  _salaryBreakdown?: string[];
  _executorList?: Record<string, string>[];
  _selectedExecutors?: Record<string, string>[];
  _editMode?: boolean;
  _shopRows?: Array<{shop: string; discount: string}>;
  _page?: number;
  _editingOrderNum?: string;
  _editingStatus?: string;
  _finishMode?: boolean;
  _editPickDate?: string;
  _editOrdersList?: Array<{num: string; label: string}>;
  expenseTemp?: { amount?: string; account?: string; date?: string; article?: string; comment?: string };
  _expenseArticles?: string[];
}

interface BotContext extends Context {
  session: SessionData;
}

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error("TELEGRAM_BOT_TOKEN is not set");
  process.exit(1);
}

const bot = new Telegraf<BotContext>(BOT_TOKEN);

bot.use(session());

function ensureSession(ctx: BotContext) {
  if (!ctx.session) ctx.session = {};
}

function resetDraft(ctx: BotContext) {
  ctx.session.draft = {
    phone: "",
    clientName: "",
    source: "",
    address: "",
    city: "",
    responsible: "",
    date: "",
    time: "",
    comment: "",
    transport: "",
    mileage: "",
    tripCost: "",
    surchargePercent: "",
    works: [],
    materials: [],
    salary: [],
    operations: [],
  };
  ctx.session.worksTemp = {};
  ctx.session.materialsTemp = {};
  ctx.session.salaryTemp = {};
  ctx.session.opsTemp = {};
  ctx.session.messageIds = [];
  ctx.session._selectedExecutors = [];
  ctx.session._executorList = [];
  ctx.session._editMode = false;
  ctx.session._editingOrderNum = undefined;
  ctx.session._editingStatus = undefined;
  ctx.session._editPickDate = undefined;
  ctx.session._editOrdersList = undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function normalizePhoneTo8(phone: string): string {
  const digits = (phone || "").replace(/\D/g, "");
  if (!digits) return "";
  const tail = digits.length > 10 ? digits.slice(-10) : digits;
  return tail.length === 10 ? `8${tail}` : digits;
}

function isManagerRole(emp: Record<string, string> | undefined): boolean {
  return (emp?.["Должность"] || "").trim().replace(/ё/g, "е") === "Руководитель";
}

async function applyJurLicoSurcharge(ctx: BotContext, client: Record<string, string> | undefined) {
  // Автоустановка наценки 10% если в СПР. Клиенты у телефона "Тип клиента" = "Юр. лицо".
  // Не перетираем, если у руководителя уже задано вручную.
  if (!ctx.session.draft) return;
  const tipKey = Object.keys(client || {}).find(
    (k) => k.trim().toLowerCase() === "тип клиента",
  );
  const tip = (tipKey && client ? client[tipKey] : "").toString().trim().toLowerCase();
  const isJur = tip.includes("юр");
  const manager = isManagerRole(ctx.session.employee);
  if (isJur) {
    if (!manager || !ctx.session.draft.surchargePercent) {
      ctx.session.draft.surchargePercent = "10";
    }
  } else {
    // Для не-руководителей: НЕ затираем уже сохранённую наценку
    // (например, при загрузке заявки, созданной с наценкой).
    if (!manager && !ctx.session.draft.surchargePercent) {
      ctx.session.draft.surchargePercent = "";
    }
  }
}
function fmt(v: any): string {
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/\s/g, "").replace(",", "."));
  if (isNaN(n)) return String(v ?? "");
  const r = round2(n);
  if (Number.isInteger(r)) return String(r);
  return r.toFixed(2).replace(/0$/, "");
}

async function preselectExecutorsFromSalary(ctx: BotContext) {
  try {
    const allEmps = await getEmployees();
    const norm = (s: string) => (s || "").trim().toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ");
    const empByName = new Map<string, Record<string, string>>();
    for (const e of allEmps) empByName.set(norm(e["Сотрудник"] || ""), e);
    const salary = (ctx.session.draft?.salary || []) as any[];
    const executorOnly = salary.filter((s: any) => {
      const flag = (s.isExecutor || "").toString().trim().toUpperCase();
      return flag !== "FALSE" && flag !== "ЛОЖЬ" && flag !== "0";
    });
    const seen = new Set<string>();
    const execs: Record<string, string>[] = [];
    for (const s of executorOnly) {
      const name = (s.employee || "").trim();
      if (!name) continue;
      const k = norm(name);
      if (seen.has(k)) continue;
      seen.add(k);
      const found = empByName.get(k);
      if (found) execs.push(found);
      else execs.push({ "Сотрудник": name, "Должность": s.role || "Мастер", "Город": ctx.session.draft?.city || "" });
    }
    ctx.session._selectedExecutors = execs;
  } catch (e: any) {
    console.error("preselect executors error:", e?.message || e);
  }
}

async function sendAndTrack(ctx: BotContext, text: string, extra?: any) {
  const msg = await ctx.reply(text, { parse_mode: "HTML", ...extra });
  if (ctx.session.messageIds) ctx.session.messageIds.push(msg.message_id);
  return msg;
}

async function editOrSend(ctx: BotContext, text: string, markup: any) {
  try {
    await ctx.editMessageText(text, {
      parse_mode: "HTML",
      ...markup,
    });
  } catch {
    await sendAndTrack(ctx, text, markup);
  }
}

function menuButtonsForRole(emp: Record<string, string> | undefined): any[][] {
  const role = (emp?.["Должность"] || "").trim().replace(/ё/g, "е");
  if (role === "Мастер" || role === "Наемник") {
    return [
      [Markup.button.callback("📅 Заявки на сегодня", "menu_today")],
      [Markup.button.callback("📂 Выбрать заявку", "menu_orders")],
    ];
  }
  if (role === "Прораб" || role === "Диспетчер" || role === "Руководитель") {
    const buttons: any[][] = [
      [Markup.button.callback("📋 Создать заявку", "menu_new")],
      [Markup.button.callback("🎤 Заявка голосом (ИИ)", "menu_voice")],
      [Markup.button.callback("✏️ Редактировать заявку", "menu_edit")],
      [Markup.button.callback("📅 Заявки на сегодня", "menu_today")],
    ];
    if (role === "Прораб") {
      buttons.push([Markup.button.callback("💸 Внести расходы", "menu_expense")]);
    }
    return buttons;
  }
  return [
    [Markup.button.callback("📂 Последние заявки", "menu_orders")],
  ];
}

async function showMainMenu(ctx: BotContext, greeting = "") {
  let emp = ctx.session.employee;
  if (!emp && ctx.from?.id) {
    try {
      const fetched = await getEmployeeByTgId(String(ctx.from.id));
      if (fetched) {
        emp = fetched;
        ctx.session.employee = fetched;
      }
    } catch {}
  }
  let msg = greeting;
  if (!msg && emp) {
    msg = `👋 <b>${emp["Сотрудник"]}</b>\n${emp["Должность"]} • ${emp["Город"]}`;
  }
  if (!/Выберите действие/i.test(msg)) {
    msg += (msg ? "\n\n" : "") + "Выберите действие:";
  }

  return ctx.reply(msg, {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard(menuButtonsForRole(emp)),
  });
}

function canCreateOrder(emp: Record<string, string> | undefined): boolean {
  const role = (emp?.["Должность"] || "").trim().replace(/ё/g, "е");
  // Явно запрещаем мастерам/наемникам, чтобы любые опечатки/варианты роли
  // не давали им доступ к созданию заявок.
  if (role === "Мастер" || role === "Наемник") return false;
  return role === "Прораб" || role === "Диспетчер" || role === "Руководитель";
}

function mainMenuRows(emp: Record<string, string> | undefined): any[][] {
  return menuButtonsForRole(emp);
}
function mainMenuMarkup(emp: Record<string, string> | undefined) {
  return Markup.inlineKeyboard(menuButtonsForRole(emp));
}

async function askReceiptForLastMaterial(ctx: BotContext) {
  if (!yandexEnabled) {
    // Если Яндекс.Диск не настроен — пропускаем шаг тихо
    return askMaterialsMenu(ctx);
  }
  const mats = ctx.session.draft?.materials || [];
  if (!mats.length) return askMaterialsMenu(ctx);
  const last = mats[mats.length - 1];
  // Со склада — чек не нужен
  if ((last.shop || "").toLowerCase().includes("склад")) {
    return askMaterialsMenu(ctx);
  }
  ctx.session.step = "await_receipt";
  return sendAndTrack(
    ctx,
    `📸 Прикрепите фото или PDF чека для «${last.name}» (${last.shop || "без магазина"}).\n\nИли пропустите, если чека нет.`,
    Markup.inlineKeyboard([[Markup.button.callback("⏭ Пропустить чек", "receipt_skip")]]),
  );
}

function backButton(callbackData: string) {
  return [Markup.button.callback("◀ Назад", callbackData)];
}

const PAGE_SIZE = 10;

function paginateButtons(
  items: Array<{label: string; callback: string}>,
  page: number,
  prefix: string,
  extraButtons?: any[][],
  perRow: number = 2
): any[][] {
  const start = page * PAGE_SIZE;
  const pageItems = items.slice(start, start + PAGE_SIZE);
  const totalPages = Math.ceil(items.length / PAGE_SIZE);

  const buttons: any[][] = [];
  for (let i = 0; i < pageItems.length; i += perRow) {
    const row: any[] = [];
    for (let j = 0; j < perRow && pageItems[i + j]; j++) {
      row.push(Markup.button.callback(pageItems[i + j].label.slice(0, 90), pageItems[i + j].callback));
    }
    buttons.push(row);
  }

  if (totalPages > 1) {
    const nav: any[] = [];
    if (page > 0) nav.push(Markup.button.callback("◀ Пред.", `${prefix}page_${page - 1}`));
    nav.push(Markup.button.callback(`${page + 1}/${totalPages}`, "cal_noop"));
    if (page < totalPages - 1) nav.push(Markup.button.callback("След. ▶", `${prefix}page_${page + 1}`));
    buttons.push(nav);
  }

  if (extraButtons) buttons.push(...extraButtons);
  return buttons;
}

bot.command("start", async (ctx) => {
  ensureSession(ctx);
  const tgId = String(ctx.from.id);
  const emp = await getEmployeeByTgId(tgId);

  if (!emp) {
    return ctx.reply(
      `⛔ Ваш Telegram ID (${tgId}) не найден в таблице сотрудников.\nОбратитесь к руководителю для добавления.`
    );
  }

  ctx.session.employee = emp;
  ctx.session.step = undefined;
  ctx.session.draft = undefined;
  ctx.session._editingOrderNum = undefined;
  ctx.session._editingStatus = undefined;

  return showMainMenu(
    ctx,
    `👋 Добро пожаловать, <b>${emp["Сотрудник"]}</b>!\n${emp["Должность"]} • ${emp["Город"]}`
  );
});

bot.command("new", async (ctx) => {
  ensureSession(ctx);
  const tgId = String(ctx.from.id);
  if (!ctx.session.employee) {
    const emp = await getEmployeeByTgId(tgId);
    if (!emp)
      return ctx.reply("⛔ Вы не зарегистрированы. Используйте /start");
    ctx.session.employee = emp;
  }
  if (!canCreateOrder(ctx.session.employee)) {
    return ctx.reply("⛔ У вас нет прав на создание заявки.");
  }

  resetDraft(ctx);
  const today = new Date().toLocaleDateString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
  ctx.session.draft.date = today;
  return askPhone(ctx);
});

async function askPhone(ctx: BotContext) {
  ctx.session.step = "phone";
  return sendAndTrack(
    ctx,
    `📋 <b>Создание новой заявки</b>\n\nШаг 1/10: Введите <b>номер телефона</b> клиента:`,
    Markup.inlineKeyboard([backButton("back_menu")])
  );
}

async function handleVoiceOrder(ctx: BotContext) {
  if (!aiEnabled) {
    return ctx.reply("⚠️ Голосовой ввод недоступен — ИИ не настроен.");
  }
  const voice = (ctx.message as any)?.voice;
  if (!voice) return;

  await ctx.reply("🎧 Слушаю и расшифровываю...");
  let transcript = "";
  try {
    const link = await ctx.telegram.getFileLink(voice.file_id);
    const res = await fetch(link.toString());
    const arr = await res.arrayBuffer();
    const buf = Buffer.from(arr);
    transcript = await transcribeVoice(buf, "voice.ogg");
  } catch (e: any) {
    console.error("transcribe error:", e?.message || e);
    return ctx.reply("❌ Не удалось расшифровать голос: " + (e?.message || "ошибка"));
  }

  if (!transcript.trim()) {
    return ctx.reply("❌ Не удалось распознать речь. Попробуйте ещё раз.");
  }

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  try {
    await ctx.reply(`📝 <b>Распознано:</b>\n<i>${esc(transcript)}</i>\n\n🤖 Заполняю заявку...`, { parse_mode: "HTML" });
  } catch {
    await ctx.reply(`Распознано: ${transcript}\n\nЗаполняю заявку...`);
  }

  const today = new Date().toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
  const empCity = ctx.session.employee?.["Город"] || "";

  let cities: string[] = [];
  let sources: string[] = [];
  try {
    const lists = await getLists();
    cities = lists["Город"] || lists["Города"] || [];
    sources = lists["Источники привлечения"] || [];
  } catch (e: any) {
    console.warn("voice-ctx lists fetch warning:", e?.message);
  }

  let parsed;
  try {
    parsed = await extractOrderDraft(transcript, { cities, today });
  } catch (e: any) {
    console.error("extract error:", e?.message || e);
    return ctx.reply("❌ Не удалось разобрать текст: " + (e?.message || "ошибка"));
  }

  resetDraft(ctx);
  const d = ctx.session.draft;
  d.phone = normalizePhoneTo8(parsed.phone || "");
  d.clientName = parsed.clientName || "";
  d.city = parsed.city || empCity;
  d.address = parsed.address || "";
  d.date = today;
  d.comment = parsed.comment || "";

  let clientFromDb: any = null;
  if (d.phone) {
    clientFromDb = await findClientByPhone(d.phone).catch(() => null);
    if (clientFromDb) {
      d.clientName = clientFromDb["Клиент"] || d.clientName;
      d.source = clientFromDb["Источник"] || d.source;
      await applyJurLicoSurcharge(ctx, clientFromDb);
    }
  }

  // Если адрес есть — попробуем подтянуть город по нему
  if (d.phone && d.address && !d.city) {
    try {
      const cityFromAddr = await getCityForPhoneAddress(d.phone, d.address);
      if (cityFromAddr) d.city = cityFromAddr;
    } catch {}
  }

  // Автоподстановка прораба города
  if (d.city && !d.responsible) {
    try {
      const foreman = await getForemanByCity(d.city);
      if (foreman?.["Сотрудник"]) d.responsible = foreman["Сотрудник"];
    } catch {}
  }

  await ctx.reply("✅ Черновик заполнен.");

  // Если телефон не найден в базе и не указано имя клиента — спросим (можно голосом)
  if (!clientFromDb && !d.clientName) {
    ctx.session.step = "client_name";
    return sendAndTrack(
      ctx,
      "👤 Клиент по этому номеру не найден.\nВведите <b>ФИО клиента</b> (или отправьте голосовое):",
      Markup.inlineKeyboard([backButton("back_menu")]),
    );
  }
  // Если источник не задан — спросим
  if (!clientFromDb && !d.source) {
    const srcList = sources.slice();
    if (srcList.length) {
      ctx.session._sourceList = srcList;
      ctx.session._page = 0;
      ctx.session._editMode = true;
      return showSourceButtons(ctx);
    }
  }

  ctx.session.step = undefined;
  return showSummary(ctx);
}

bot.on("voice", async (ctx) => {
  ensureSession(ctx);
  if (!ctx.session.employee) {
    const emp = await getEmployeeByTgId(String(ctx.from.id));
    if (!emp) return ctx.reply("⛔ Используйте /start для регистрации.");
    ctx.session.employee = emp;
  }
  if (!canCreateOrder(ctx.session.employee)) return;
  if (ctx.session.step === "await_voice") return handleVoiceOrder(ctx);

  // Голосовой ввод как замена тексту: ФИО клиента / источник
  if (ctx.session.step === "client_name" || ctx.session.step === "source") {
    if (!aiEnabled) {
      return ctx.reply("⚠️ Голосовой ввод недоступен — ИИ не настроен.");
    }
    const voice = (ctx.message as any)?.voice;
    if (!voice) return;
    try {
      const link = await ctx.telegram.getFileLink(voice.file_id);
      const res = await fetch(link.toString());
      const arr = await res.arrayBuffer();
      const transcript = (await transcribeVoice(Buffer.from(arr), "voice.ogg")).trim();
      if (!transcript) return ctx.reply("❌ Не удалось распознать речь. Попробуйте ещё раз.");
      const cleaned = transcript.replace(/[.!?]+$/, "").trim();
      await ctx.reply(`📝 Распознано: <i>${cleaned.replace(/[<>&]/g, "")}</i>`, { parse_mode: "HTML" });
      if (ctx.session.step === "client_name") return handleClientName(ctx, cleaned);
      if (ctx.session.step === "source") return handleSource(ctx, cleaned);
    } catch (e: any) {
      console.error("voice transcribe error:", e?.message || e);
      return ctx.reply("❌ Не удалось расшифровать голос: " + (e?.message || "ошибка"));
    }
  }

  return ctx.reply(
    "🎤 Чтобы создать заявку голосом, нажмите в меню «🎤 Заявка голосом (ИИ)» — после этого я приму ваше голосовое.",
  );
});

bot.on(["photo", "document"], async (ctx) => {
  ensureSession(ctx);
  if (ctx.session.step !== "await_receipt") return;
  if (!yandexEnabled) {
    return ctx.reply("⚠️ Загрузка чеков недоступна — Яндекс.Диск не настроен.");
  }
  const mats = ctx.session.draft?.materials || [];
  if (!mats.length) {
    ctx.session.step = undefined;
    return ctx.reply("⚠️ Нет материала для прикрепления чека.");
  }

  const msg: any = ctx.message;
  let fileId: string;
  let origName = "";
  let mime = "image/jpeg";
  let ext = "jpg";

  if (msg.photo && Array.isArray(msg.photo) && msg.photo.length) {
    fileId = msg.photo[msg.photo.length - 1].file_id;
    mime = "image/jpeg";
    ext = "jpg";
  } else if (msg.document) {
    fileId = msg.document.file_id;
    mime = msg.document.mime_type || "application/octet-stream";
    origName = msg.document.file_name || "";
    const m = origName.match(/\.([a-z0-9]+)$/i);
    if (m) ext = m[1].toLowerCase();
    else if (mime.includes("pdf")) ext = "pdf";
    else if (mime.includes("png")) ext = "png";
    else if (mime.includes("jpeg") || mime.includes("jpg")) ext = "jpg";
  } else {
    return;
  }

  await ctx.reply("📤 Загружаю чек на Яндекс.Диск...");
  try {
    const link = await ctx.telegram.getFileLink(fileId);
    const res = await fetch(link.toString());
    const buf = Buffer.from(await res.arrayBuffer());

    const last = mats[mats.length - 1];
    const d = ctx.session.draft;
    const orderRef = ctx.session._editingOrderNum
      ? `заявка_${ctx.session._editingOrderNum}`
      : `черновик_${(d?.phone || "").replace(/\D/g, "") || Date.now()}`;
    const safeDateFolder = (s: string) => {
      const raw = (s || "").toString().trim();
      const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
      const ddmm = raw.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})/);
      if (ddmm) {
        const dd = ddmm[1].padStart(2, "0");
        const mm = ddmm[2].padStart(2, "0");
        return `${ddmm[3]}-${mm}-${dd}`;
      }
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    };
    const dateFolder = safeDateFolder(String(d?.date || ""));
    const folder = `/CNTRL Чеки/${dateFolder} ${orderRef}`;
    const ts = Date.now();
    const filename = `${ts}_${sanitizeFilename(last.name || "material")}_${sanitizeFilename(last.shop || "shop")}.${ext}`;

    const result = await uploadReceipt(buf, filename, folder, mime);
    last.receipt = result.publicUrl || result.path;

    ctx.session.step = undefined;
    const linkText = result.publicUrl ? `\n🔗 ${result.publicUrl}` : `\n📁 ${result.path}`;
    await ctx.reply(`✅ Чек сохранён на Яндекс.Диск.${linkText}`);
    return askMaterialsMenu(ctx);
  } catch (e: any) {
    console.error("receipt upload error:", e?.message || e);
    return ctx.reply(
      `❌ Не удалось загрузить чек: ${e?.message || "ошибка"}\n\nПопробуйте ещё раз или нажмите «⏭ Пропустить чек».`,
    );
  }
});

bot.on("text", async (ctx) => {
  ensureSession(ctx);
  const text = ctx.message.text.trim();

  if (text.match(/^\/order_(\d+)$/)) {
    const num = text.match(/^\/order_(\d+)$/)![1];
    return handleViewOrder(ctx, num);
  }

  if (ctx.session.step === "find_order") {
    const num = text.replace(/[^\d]/g, "");
    if (!num) return sendAndTrack(ctx, "Введите номер заявки (только цифры):");
    ctx.session.step = undefined;
    return handleViewOrder(ctx, num);
  }

  if (!ctx.session.step) return;

  const handlers: Record<string, (ctx: BotContext, text: string) => any> = {
    phone: handlePhone,
    client_name: handleClientName,
    source: handleSource,
    address_input: handleAddressInput,
    date: handleDate,
    time: handleTime,
    comment: handleComment,
    work_category: handleWorkCategory,
    work_search_query: async (ctx: BotContext, text: string) => {
      const q = (text || "").trim();
      if (q.length < 2) {
        return sendAndTrack(ctx, "❌ Введите минимум 2 символа для поиска.");
      }
      const city = ctx.session.draft?.city || "";
      const found = await searchWorks(q, city);
      if (!found.length) {
        return sendAndTrack(
          ctx,
          `Работы с «${q}» в городе «${city || "—"}» не найдены. Попробуйте другое слово.`,
          Markup.inlineKeyboard([backButton("back_works")]),
        );
      }
      // Категория для шага после выбора (подставим из найденной работы при клике)
      ctx.session.worksTemp = ctx.session.worksTemp || {};
      ctx.session.worksTemp.category = found[0]["Категория"] || "";
      ctx.session._worksList = found;
      ctx.session._page = 0;
      ctx.session.step = "work_select";
      return showWorkButtons(ctx);
    },
    work_select: handleWorkSelect,
    work_quantity: handleWorkQuantity,
    work_executor: handleWorkExecutor,
    work_price_new: async (ctx: BotContext, text: string) => {
      const v = text.replace(/\s/g, "").replace(",", ".");
      const num = parseFloat(v);
      if (isNaN(num) || num < 0) {
        return sendAndTrack(ctx, "❌ Введите корректную цену (число ≥ 0):");
      }
      ctx.session.worksTemp.price = String(num);
      ctx.session.worksTemp.priceOverride = true;
      ctx.session.step = "work_quantity";
      return sendAndTrack(
        ctx,
        `✅ Цена: ${num}₽\n\nВведите количество для "<b>${ctx.session.worksTemp.name}</b>":\n(или отправьте 1)`,
        Markup.inlineKeyboard([backButton("back_works")]),
      );
    },
    work_price_existing: async (ctx: BotContext, text: string) => {
      const v = text.replace(/\s/g, "").replace(",", ".");
      const num = parseFloat(v);
      if (isNaN(num) || num < 0) {
        return sendAndTrack(ctx, "❌ Введите корректную цену (число ≥ 0):");
      }
      const idx = ctx.session._editingWorkPriceIdx;
      if (idx == null || !ctx.session.draft?.works?.[idx]) {
        ctx.session._editingWorkPriceIdx = undefined;
        ctx.session.step = undefined;
        return askWorksMenu(ctx);
      }
      ctx.session.draft.works[idx].price = String(num);
      ctx.session.draft.works[idx].priceOverride = true;
      ctx.session._editingWorkPriceIdx = undefined;
      ctx.session.step = undefined;
      return askWorksMenu(ctx);
    },
    material_price_existing: async (ctx: BotContext, text: string) => {
      const v = text.replace(/\s/g, "").replace(",", ".");
      const num = parseFloat(v);
      if (isNaN(num) || num < 0) {
        return sendAndTrack(ctx, "❌ Введите корректную цену (число ≥ 0):");
      }
      const idx = ctx.session._editingMatPriceIdx;
      if (idx == null || !ctx.session.draft?.materials?.[idx]) {
        ctx.session._editingMatPriceIdx = undefined;
        ctx.session.step = undefined;
        return askMaterialsMenu(ctx);
      }
      const m = ctx.session.draft.materials[idx];
      m.price = String(num);
      const dRaw = (m.discount || "").toString().replace("%", "").replace(",", ".");
      const dNum = parseFloat(dRaw);
      if (!isNaN(dNum) && dNum > 0) {
        const pct = dNum > 1 ? dNum / 100 : dNum;
        m.priceWithDiscount = String(Math.round(num * (1 - pct) * 100) / 100);
      } else {
        m.priceWithDiscount = String(num);
      }
      ctx.session._editingMatPriceIdx = undefined;
      ctx.session.step = undefined;
      return askMaterialsMenu(ctx);
    },
    material_cost_existing: async (ctx: BotContext, text: string) => {
      const v = text.replace(/\s/g, "").replace(",", ".");
      const num = parseFloat(v);
      if (isNaN(num) || num < 0) {
        return sendAndTrack(ctx, "❌ Введите корректную себестоимость (число ≥ 0):");
      }
      const idx = ctx.session._editingMatCostIdx;
      if (idx == null || !ctx.session.draft?.materials?.[idx]) {
        ctx.session._editingMatCostIdx = undefined;
        ctx.session.step = undefined;
        return askMaterialsMenu(ctx);
      }
      const m = ctx.session.draft.materials[idx];
      m.cost = String(num);
      m.priceWithDiscount = String(num);
      ctx.session._editingMatCostIdx = undefined;
      ctx.session.step = undefined;
      return askMaterialsMenu(ctx);
    },
    material_quantity: handleMaterialQuantity,
    material_price: handleMaterialPrice,
    material_custom_price: async (ctx: BotContext, text: string) => {
      ctx.session.materialsTemp.price = text.replace(/\s/g, "").replace(",", ".");
      return askMaterialShop(ctx);
    },
    material_shop: handleMaterialShop,
    material_cost_override: async (ctx: BotContext, text: string) => {
      const cost = parseFloat(text.replace(/\s/g, "").replace(",", "."));
      const mt = ctx.session.materialsTemp;
      ctx.session.draft.materials.push({
        name: mt.name,
        unit: mt.unit,
        quantity: mt.quantity,
        price: mt.price,
        priceWithDiscount: mt.priceWithDiscount || mt.price,
        shop: mt.shop,
        discount: mt.discount || "",
        cost: !isNaN(cost) && cost > 0 ? String(cost) : "",
      });
      ctx.session.materialsTemp = {};
      ctx.session.step = undefined;
      return askReceiptForLastMaterial(ctx);
    },
    salary_employee: handleSalaryEmployee,
    salary_amount: handleSalaryAmount,
    bonus_amount: handleBonusAmount,
    penalty_amount: handlePenaltyAmount,
    mileage: handleMileage,
    transport_custom: async (ctx: BotContext, text: string) => {
      const amount = text.replace(/\s/g, "").replace(",", ".");
      ctx.session.draft.transport = "Свой";
      ctx.session.draft.mileage = "";
      ctx.session.draft.tripCost = amount;
      if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
      return askWorksMenu(ctx);
    },
    op_amount: handleOpAmount,
    op_account: handleOpAccount,
    ask_markup_pct: async (ctx: BotContext, text: string) => {
      const v = text.replace(/\s/g, "").replace(",", ".").replace("%", "");
      const num = parseFloat(v);
      if (isNaN(num) || num < 0) {
        return sendAndTrack(ctx, "❌ Введите неотрицательное число (например, 15 или 12.5):");
      }
      ctx.session.draft.surchargePercent = num === 0 ? "" : String(Math.round(num * 100) / 100);
      ctx.session.step = undefined;
      ctx.session._editMode = false;
      return showSummary(ctx);
    },
    expense_amount: async (ctx: BotContext, text: string) => {
      const v = text.replace(/\s/g, "").replace(",", ".");
      const num = parseFloat(v);
      if (isNaN(num) || num <= 0) {
        return sendAndTrack(ctx, "❌ Введите корректную сумму больше 0:");
      }
      ctx.session.expenseTemp!.amount = v;
      return askExpenseAccount(ctx);
    },
    expense_comment: async (ctx: BotContext, text: string) => {
      ctx.session.expenseTemp!.comment = text === "-" ? "" : text;
      return saveExpense(ctx);
    },
  };

  const handler = handlers[ctx.session.step];
  if (handler) return handler(ctx, text);
});

bot.on("callback_query", async (ctx) => {
  ensureSession(ctx);
  if (!("data" in ctx.callbackQuery)) return;
  const data = ctx.callbackQuery.data;

  if (data === "noop") return ctx.answerCbQuery();
  if (data.startsWith("reass_")) {
    const orderNum = data.slice(6);
    try {
      await ctx.answerCbQuery();
      const order = await getOrderByNumber(orderNum);
      if (!order) {
        await ctx.reply(`❌ Заявка №${orderNum} не найдена.`);
        return;
      }
      const status = (order["Статус"] || "").trim();
      if (status && status !== "Новая" && status !== "В работе") {
        await ctx.reply(`⛔ Нельзя переназначить заявку в статусе «${status}».`);
        return;
      }
      const city = (order["Город"] || "").trim();
      const currentResp = (order["Ответственный"] || "").trim();
      const myName = (ctx.session.employee?.["Сотрудник"] || "").trim();
      let employees = await getEmployeesByCity(city);
      let candidates = employees.filter((e) =>
        ["Прораб", "Мастер"].includes((e["Должность"] || "").trim())
      );
      if (candidates.length === 0) {
        const allEmps = await getEmployees();
        candidates = allEmps.filter((e) =>
          ["Прораб", "Мастер", "Руководитель"].includes((e["Должность"] || "").trim())
        );
      }
      const list = candidates
        .map((e) => ({
          name: (e["Сотрудник"] || "").trim(),
          role: (e["Должность"] || "").trim(),
          tgId: (e["ТГ ID"] || "").trim(),
        }))
        .filter((x) => x.name && x.name !== myName && x.name !== currentResp)
        .sort((a, b) => a.name.localeCompare(b.name, "ru"));
      if (list.length === 0) {
        await ctx.reply("⛔ Нет других кандидатов для переназначения.");
        return;
      }
      ctx.session._reassignOrderNum = orderNum;
      ctx.session._reassignList = list;
      const buttons = list.map((p, i) => [
        Markup.button.callback(`${p.name} (${p.role})`, `reasn_${i}`),
      ]);
      buttons.push([Markup.button.callback("✖️ Отмена", "reass_cancel")]);
      await ctx.reply(
        `🔁 Переназначение заявки №${orderNum}\nГород: <b>${city || "—"}</b>\nТекущий: ${currentResp || "—"}\n\nВыберите нового ответственного:`,
        { parse_mode: "HTML", ...Markup.inlineKeyboard(buttons) },
      );
    } catch (e: any) {
      console.error("reass_ error:", e);
      await ctx.reply(`❌ Ошибка: ${e?.message || e}`);
    }
    return;
  }
  if (data === "reass_cancel") {
    ctx.session._reassignOrderNum = undefined;
    ctx.session._reassignList = undefined;
    await ctx.answerCbQuery("Отменено");
    try { await ctx.deleteMessage(); } catch {}
    return;
  }
  if (data.startsWith("reasn_")) {
    const idx = parseInt(data.slice(6), 10);
    const orderNum = ctx.session._reassignOrderNum;
    const pick = ctx.session._reassignList?.[idx];
    if (!orderNum || !pick) {
      await ctx.answerCbQuery("Сессия устарела");
      return;
    }
    try {
      await ctx.answerCbQuery("⏳ Переназначаю...");
      await updateOrderField(orderNum, "Ответственный", pick.name);
      const order = await getOrderByNumber(orderNum);
      const summary = order ? buildSheetOrderSummary(order as any) : `№${orderNum}`;
      await notifyResponsible(orderNum, pick.name, summary);
      await ctx.editMessageText(
        `🔁 Заявка №${orderNum} переназначена на <b>${pick.name}</b> (${pick.role}).`,
        { parse_mode: "HTML" },
      );
    } catch (e: any) {
      console.error("reasn_ error:", e);
      await ctx.reply(`❌ Ошибка: ${e?.message || e}`);
    } finally {
      ctx.session._reassignOrderNum = undefined;
      ctx.session._reassignList = undefined;
    }
    return;
  }
  if (data.startsWith("take_")) {
    const orderNum = data.slice(5);
    try {
      await ctx.answerCbQuery("⏳ Беру в работу...");
      const ts = nowDateTime();
      await updateOrderField(orderNum, "Дата начала", ts);
      try {
        await updateOrderField(orderNum, "Статус", "В работе");
      } catch (e) {
        console.error("set status В работе error:", e);
      }
      await ctx.editMessageReplyMarkup({
        inline_keyboard: [
          [{ text: `▶️ В работе с ${ts}`, callback_data: "noop" }],
          [{ text: "✅ Завершить работу", callback_data: `finish_${orderNum}` }],
        ],
      });
    } catch (e: any) {
      console.error("take_ error:", e);
      await ctx.reply(`❌ Ошибка: ${e.message}`);
    }
    return;
  }
  if (data.startsWith("finish_") && !data.startsWith("finish_pick_")) {
    const orderNum = data.slice(7);
    try {
      await ctx.answerCbQuery("⏳ Завершаю...");
      const ts = nowDateTime();
      await updateOrderField(orderNum, "Дата выполнения", ts);
      await ctx.editMessageReplyMarkup({
        inline_keyboard: [[{ text: `✅ Завершено ${ts}`, callback_data: "noop" }]],
      });
      if (!ctx.session.employee) {
        const tgId = String(ctx.from?.id || "");
        const emp = await getEmployeeByTgId(tgId);
        if (emp) ctx.session.employee = emp;
      }
      if (await isOrderBeingEdited(orderNum)) {
        await ctx.reply(
          `⛔ Заявка №${orderNum} уже редактируется другим сотрудником. Попробуйте позже.`
        );
        return;
      }
      const loaded = await loadOrderDraft(orderNum);
      if (!loaded) {
        await ctx.reply(`❌ Заявка №${orderNum} не найдена для отчёта.`);
        return;
      }
      resetDraft(ctx);
      ctx.session.draft = { ...ctx.session.draft, ...loaded.draft };
      ctx.session._editingOrderNum = orderNum;
      ctx.session._editingStatus = "Сделано 97%";
      await preselectExecutorsFromSalary(ctx);
      ctx.session._editMode = false;
      ctx.session._finishMode = true;
      await setOrderEditingFlag(orderNum, true);
      await ctx.reply(
        `📝 Заполните отчётность по заявке №${orderNum}.\nНачинаем с выбора работ.`
      );
      return askWorksMenu(ctx);
    } catch (e: any) {
      console.error("finish_ error:", e);
      await ctx.reply(`❌ Ошибка: ${e.message}`);
    }
    return;
  }

  await ctx.answerCbQuery();

  async function ensureAccess(): Promise<Record<string, string> | null> {
    if (!ctx.session.employee) {
      const emp = await getEmployeeByTgId(String(ctx.from!.id));
      if (!emp) {
        await ctx.reply("⛔ Доступ закрыт. Обратитесь к руководителю.");
        return null;
      }
      ctx.session.employee = emp;
    }
    return ctx.session.employee;
  }

  if (data === "menu_new") {
    const emp = await ensureAccess();
    if (!emp) return;
    if (!canCreateOrder(emp)) {
      return ctx.reply("⛔ У вас нет прав на создание заявки.");
    }
    resetDraft(ctx);
    const today = new Date().toLocaleDateString("ru-RU", {
      day: "2-digit", month: "2-digit", year: "numeric",
    });
    ctx.session.draft.date = today;
    return askPhone(ctx);
  }
  if (data === "menu_voice") {
    const emp = await ensureAccess();
    if (!emp) return;
    if (!canCreateOrder(emp)) {
      return ctx.reply("⛔ У вас нет прав на создание заявки.");
    }
    if (!aiEnabled) {
      return ctx.reply("⚠️ Голосовой ввод недоступен — не настроены ключи ИИ.");
    }
    ctx.session.step = "await_voice";
    return ctx.reply(
      "🎤 <b>Заявка голосом</b>\n\nЗапишите голосовое сообщение с базовыми данными клиента — я расшифрую и заполню черновик автоматически.\n\nУпомяните: телефон клиента, имя, город, адрес и комментарий (что нужно сделать).\n\nОстальное — ответственного, дату/время, работы и материалы — выберете вручную после расшифровки.",
      { parse_mode: "HTML" }
    );
  }
  if (data === "menu_orders") {
    const emp = await ensureAccess();
    if (!emp) return;
    const now = new Date();
    const dateStatuses = await getOrderDateStatusesForEmployee(emp, now.getFullYear(), now.getMonth());
    return ctx.reply(
      "📂 <b>Выбрать заявку</b>\n\nВыберите дату.\n🔴 просрочено • 🟡 активные • ⚪️ закрытые",
      {
        parse_mode: "HTML",
        ...buildCalendar(now.getFullYear(), now.getMonth(), "selb", { dateStatuses }),
      }
    );
  }
  if (data === "menu_today") {
    const emp = await ensureAccess();
    if (!emp) return;
    const today = new Date().toLocaleDateString("ru-RU", {
      day: "2-digit", month: "2-digit", year: "numeric",
    });
    const all = await getOrdersByExecutionDate(today);
    const orders = filterOrdersForEmployee(all, emp);
    if (!orders.length) {
      return ctx.reply(
        `На сегодня (${today}) заявок нет.`,
        mainMenuMarkup(emp),
      );
    }
    let msg = `📅 <b>Заявки на ${today}:</b>\n\n`;
    for (const o of orders) {
      msg += `<b>№${o["№ заявки"]}</b> | ${o["Статус"]} | ${o["Клиент"]}\n`;
      msg += `  📍 ${o["Адрес"]}, ${o["Город"]} | 🕐 ${o["Время исполнения"] || "—"}\n\n`;
    }
    const buttons = orders.map((o) => [
      Markup.button.callback(`№${o["№ заявки"]} • ${(o["Адрес"] || "—").slice(0, 40)}`, `selo_${o["№ заявки"]}`),
    ]);
    buttons.push(...mainMenuRows(emp));
    return ctx.reply(msg, { parse_mode: "HTML", ...Markup.inlineKeyboard(buttons) });
  }
  if (data === "menu_find") {
    const emp = await ensureAccess();
    if (!emp) return;
    ctx.session.step = "find_order";
    return sendAndTrack(ctx, "🔍 Введите <b>номер заявки</b>:");
  }
  if (data === "menu_expense") {
    const emp = await ensureAccess();
    if (!emp) return;
    if ((emp["Должность"] || "").trim() !== "Прораб") {
      return ctx.reply("⛔ Эта функция доступна только Прорабу.");
    }
    ctx.session.expenseTemp = {};
    ctx.session.step = "expense_amount";
    return sendAndTrack(
      ctx,
      "💸 <b>Внести расход</b>\n\nВведите <b>сумму</b> расхода:",
      Markup.inlineKeyboard([[Markup.button.callback("❌ Отмена", "expense_cancel")]]),
    );
  }
  if (data === "expense_cancel") {
    ctx.session.expenseTemp = undefined;
    ctx.session.step = undefined;
    return showMainMenu(ctx, "↩️ Внесение расхода отменено.");
  }
  if (data.startsWith("exp_acc_page_")) {
    if (!ctx.session.expenseTemp) return ctx.answerCbQuery("Сессия истекла");
    ctx.session._page = parseInt(data.replace("exp_acc_page_", ""), 10);
    return showExpenseAccountButtons(ctx, true);
  }
  if (data.startsWith("exp_acc_")) {
    if (!ctx.session.expenseTemp) return ctx.answerCbQuery("Сессия истекла");
    const idx = parseInt(data.replace("exp_acc_", ""), 10);
    const accounts = ctx.session._accountList || [];
    if (idx >= 0 && idx < accounts.length) {
      ctx.session.expenseTemp.account = accounts[idx];
      return askExpenseDate(ctx);
    }
    return;
  }
  if (data.startsWith("expd_prev_") || data.startsWith("expd_next_")) {
    if (!ctx.session.expenseTemp) return ctx.answerCbQuery("Сессия истекла", { show_alert: false });
    const parts = data.split("_");
    let y = parseInt(parts[2], 10);
    let m = parseInt(parts[3], 10);
    if (data.startsWith("expd_prev_")) { m--; if (m < 0) { m = 11; y--; } }
    else { m++; if (m > 11) { m = 0; y++; } }
    const t = new Date();
    const todayLabel = `${String(t.getDate()).padStart(2, "0")}.${String(t.getMonth() + 1).padStart(2, "0")}.${t.getFullYear()}`;
    const calRows = buildCalendar(y, m, "expd").reply_markup.inline_keyboard;
    try {
      await ctx.editMessageReplyMarkup({
        inline_keyboard: [
          [Markup.button.callback(`📅 Сегодня (${todayLabel})`, "expd_today_btn")],
          ...calRows,
          [Markup.button.callback("❌ Отмена", "expense_cancel")],
        ],
      });
    } catch {}
    return;
  }
  if (data === "expd_noop") return;
  if (data === "expd_today_btn") {
    if (!ctx.session.expenseTemp) return ctx.answerCbQuery("Сессия истекла");
    const t = new Date();
    const dd = String(t.getDate()).padStart(2, "0");
    const mm = String(t.getMonth() + 1).padStart(2, "0");
    ctx.session.expenseTemp.date = `${dd}.${mm}.${t.getFullYear()}`;
    return askExpenseArticle(ctx);
  }
  if (data.startsWith("expd_d_")) {
    if (!ctx.session.expenseTemp) return ctx.answerCbQuery("Сессия истекла");
    ctx.session.expenseTemp.date = data.replace("expd_d_", "");
    return askExpenseArticle(ctx);
  }
  if (data.startsWith("exp_art_page_")) {
    if (!ctx.session.expenseTemp) return ctx.answerCbQuery("Сессия истекла");
    ctx.session._page = parseInt(data.replace("exp_art_page_", ""), 10);
    return showExpenseArticleButtons(ctx, true);
  }
  if (data.startsWith("exp_art_")) {
    if (!ctx.session.expenseTemp) return ctx.answerCbQuery("Сессия истекла");
    const idx = parseInt(data.replace("exp_art_", ""), 10);
    const arts = ctx.session._expenseArticles || [];
    if (idx >= 0 && idx < arts.length) {
      ctx.session.expenseTemp.article = arts[idx];
      ctx.session.step = "expense_comment";
      return sendAndTrack(
        ctx,
        `Статья: <b>${arts[idx]}</b>\n\nВведите <b>комментарий</b> (или «-» чтобы пропустить):`,
        Markup.inlineKeyboard([[Markup.button.callback("➡️ Без комментария", "exp_skip_comment")]]),
      );
    }
    return;
  }
  if (data === "exp_skip_comment") {
    ctx.session.expenseTemp!.comment = "";
    return saveExpense(ctx);
  }
  if (data === "menu_edit") {
    const emp = await ensureAccess();
    if (!emp) return;
    if (!canCreateOrder(emp)) {
      return ctx.reply("⛔ У вас нет прав на редактирование.");
    }
    const now = new Date();
    const dateStatuses = await getEditableOrderDateStatusesForEmployee(emp, now.getFullYear(), now.getMonth());
    return sendAndTrack(
      ctx,
      "✏️ <b>Редактирование заявки</b>\n\nВыберите <b>дату исполнения</b> заявки.\n🔴 просрочено • 🟡 активные • ⚪️ закрытые",
      buildCalendar(now.getFullYear(), now.getMonth(), "sele", { dateStatuses })
    );
  }
  if (data.startsWith("sele_prev_") || data.startsWith("sele_next_")) {
    const parts = data.split("_");
    let y = parseInt(parts[2], 10);
    let m = parseInt(parts[3], 10);
    if (data.startsWith("sele_prev_")) { m--; if (m < 0) { m = 11; y--; } }
    else { m++; if (m > 11) { m = 0; y++; } }
    const dateStatuses = await getEditableOrderDateStatusesForEmployee(ctx.session.employee, y, m);
    try {
      await ctx.editMessageReplyMarkup(
        buildCalendar(y, m, "sele", { dateStatuses }).reply_markup
      );
    } catch {}
    return;
  }
  if (data === "sele_noop") return;
  if (data.startsWith("selb_prev_") || data.startsWith("selb_next_")) {
    const parts = data.split("_");
    let y = parseInt(parts[2], 10);
    let m = parseInt(parts[3], 10);
    if (data.startsWith("selb_prev_")) { m--; if (m < 0) { m = 11; y--; } }
    else { m++; if (m > 11) { m = 0; y++; } }
    const dateStatuses = await getOrderDateStatusesForEmployee(ctx.session.employee, y, m);
    try {
      await ctx.editMessageReplyMarkup(
        buildCalendar(y, m, "selb", { dateStatuses }).reply_markup
      );
    } catch {}
    return;
  }
  if (data === "selb_noop") return;
  if (data.startsWith("selb_d_")) {
    const dateStr = data.replace("selb_d_", "");
    await ctx.reply("⏳ Ищу заявки...");
    try {
      const allOrders = await getOrdersByExecutionDate(dateStr);
      const orders = filterOrdersForEmployee(allOrders, ctx.session.employee);
      if (!orders.length) {
        return sendAndTrack(
          ctx,
          `На <b>${dateStr}</b> заявок не найдено.`,
          mainMenuMarkup(ctx.session.employee)
        );
      }
      let msg = `📋 <b>Заявки на ${dateStr}</b> (${orders.length}):\n\n`;
      for (const o of orders) {
        msg += `<b>№${o["№ заявки"]}</b> | ${o["Статус"] || "—"} | ${o["Клиент"] || "—"}\n`;
        msg += `  📍 ${o["Адрес"] || "—"}, ${o["Город"] || ""} | 🕐 ${o["Время исполнения"] || "—"}\n\n`;
      }
      const buttons: any[][] = [];
      for (let i = 0; i < orders.length; i += 2) {
        const row = [
          Markup.button.callback(`№${orders[i]["№ заявки"]}`, `selo_${orders[i]["№ заявки"]}`),
        ];
        if (orders[i + 1]) {
          row.push(Markup.button.callback(`№${orders[i + 1]["№ заявки"]}`, `selo_${orders[i + 1]["№ заявки"]}`));
        }
        buttons.push(row);
      }
      buttons.push(...mainMenuRows(ctx.session.employee));
      return sendAndTrack(ctx, msg, Markup.inlineKeyboard(buttons));
    } catch (err: any) {
      console.error("selb_d error:", err);
      return ctx.reply(`❌ Ошибка: ${err.message}`);
    }
  }
  if (data.startsWith("sele_d_")) {
    const dateStr = data.replace("sele_d_", "");
    ctx.session._editPickDate = dateStr;
    await ctx.reply("⏳ Ищу заявки...");
    try {
      const allOrders = await getOrdersByExecutionDate(dateStr);
      const orders = filterEditableOrdersForEmployee(allOrders, ctx.session.employee);
      if (!orders.length) {
        return sendAndTrack(
          ctx,
          `На <b>${dateStr}</b> заявок не найдено.`,
          mainMenuMarkup(ctx.session.employee)
        );
      }
      const list = orders.map((o) => ({
        num: o["№ заявки"],
        label: `№${o["№ заявки"]} | ${o["Клиент"] || "—"} | ${o["Адрес"] || "—"}`,
      }));
      ctx.session._editOrdersList = list;
      const buttons = list.map((o) => [
        Markup.button.callback(o.label.slice(0, 60), `selo_${o.num}`),
      ]);
      buttons.push(...mainMenuRows(ctx.session.employee));
      return sendAndTrack(
        ctx,
        `📋 Заявки на <b>${dateStr}</b> (${list.length}):\n\nВыберите для редактирования:`,
        Markup.inlineKeyboard(buttons)
      );
    } catch (err: any) {
      console.error("sele_d error:", err);
      return ctx.reply(`❌ Ошибка: ${err.message}`);
    }
  }
  if (data.startsWith("selo_")) {
    const num = data.replace("selo_", "");
    await ctx.reply("⏳ Загружаю заявку...");
    try {
      if (await isOrderBeingEdited(num)) {
        return ctx.reply(
          `⛔ Заявка №${num} уже редактируется другим сотрудником. Попробуйте позже.`,
          mainMenuMarkup(ctx.session.employee),
        );
      }
      const loaded = await loadOrderDraft(num);
      if (!loaded) return ctx.reply(`Заявка №${num} не найдена.`);
      const role = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
      const isMaster = role === "Мастер" || role === "Наемник";
      const isProrab = role === "Прораб";
      const isDispatcher = role === "Диспетчер";
      const status = (loaded.status || "").trim();
      if (isMaster && status !== "Новая" && status !== "В работе") {
        return ctx.reply(
          `⛔ Заявка №${num} в статусе «${status || "—"}». Мастер может редактировать только заявки со статусом «Новая» или «В работе».`,
          mainMenuMarkup(ctx.session.employee),
        );
      }
      if (isMaster && status === "Новая") {
        const order = await getOrderByNumber(num);
        if (!order) return ctx.reply(`Заявка №${num} не найдена.`);
        let nmsg = `📩 <b>Новая заявка №${num}</b>\n\n`;
        nmsg += `📞 ${order["Телефон"]} — ${order["Клиент"] || "—"}\n`;
        nmsg += `📍 ${order["Адрес"] || "—"}, ${order["Город"] || ""}\n`;
        nmsg += `📅 ${normalizeDateField(order["Дата исполнения"] || "") || "—"} ${order["Время исполнения"] || ""}\n`;
        nmsg += `💬 ${order["Комментарий"] || "—"}`;
        return ctx.reply(nmsg, {
          parse_mode: "HTML",
          ...Markup.inlineKeyboard([
            [Markup.button.callback("▶️ Взять в работу", `take_${num}`)],
            ...mainMenuRows(ctx.session.employee),
          ]),
        });
      }
      if (isMaster && status === "В работе") {
        const order = await getOrderByNumber(num);
        if (!order) return ctx.reply(`Заявка №${num} не найдена.`);
        const startSet = (order["Дата начала"] || "").trim();
        const endSet = (order["Дата выполнения"] || "").trim();
        // Если работа начата и завершена (обе даты стоят) — сразу к отчётности
        if (startSet && endSet) {
          resetDraft(ctx);
          ctx.session.draft = { ...ctx.session.draft, ...loaded.draft };
          ctx.session._editingOrderNum = num;
          ctx.session._editingStatus = "Сделано 97%";
          await preselectExecutorsFromSalary(ctx);
          ctx.session._editMode = false;
          ctx.session._finishMode = true;
          await setOrderEditingFlag(num, true);
          await ctx.reply(
            `📝 Заполните отчётность по заявке №${num}.\nНачинаем с выбора работ.`
          );
          return askWorksMenu(ctx);
        }
        // Иначе показываем кнопку "Завершить работу"
        let nmsg = `▶️ <b>Заявка №${num}</b> в работе${startSet ? ` с ${startSet}` : ""}\n\n`;
        nmsg += `📞 ${order["Телефон"]} — ${order["Клиент"] || "—"}\n`;
        nmsg += `📍 ${order["Адрес"] || "—"}, ${order["Город"] || ""}\n`;
        nmsg += `📅 ${normalizeDateField(order["Дата исполнения"] || "") || "—"} ${order["Время исполнения"] || ""}\n`;
        nmsg += `💬 ${order["Комментарий"] || "—"}`;
        return ctx.reply(nmsg, {
          parse_mode: "HTML",
          ...Markup.inlineKeyboard([
            [Markup.button.callback("✅ Завершить работу", `finish_${num}`)],
            ...mainMenuRows(ctx.session.employee),
          ]),
        });
      }
      if (isProrab && status !== "Новая" && status !== "В работе") {
        return ctx.reply(
          `⛔ Заявка №${num} в статусе «${status || "—"}». Прораб может редактировать только заявки со статусом «Новая» или «В работе».`,
          mainMenuMarkup(ctx.session.employee),
        );
      }
      if (isDispatcher && status !== "Новая") {
        return ctx.reply(
          `⛔ Заявка №${num} в статусе «${status || "—"}». Диспетчер может редактировать только заявки со статусом «Новая».`,
          mainMenuMarkup(ctx.session.employee),
        );
      }
      resetDraft(ctx);
      ctx.session.draft = { ...ctx.session.draft, ...loaded.draft };
      ctx.session._editingOrderNum = num;
      ctx.session._editingStatus = loaded.status;
      await preselectExecutorsFromSalary(ctx);
      await setOrderEditingFlag(num, true);
      return showSummary(ctx);
    } catch (err: any) {
      console.error("selo error:", err);
      return ctx.reply(`❌ Ошибка загрузки: ${err.message}`);
    }
  }
  if (data === "save_edit") return handleSaveEdit(ctx);
  if (data === "menu_home" || data === "back_menu") {
    const editingNum = ctx.session._editingOrderNum;
    if (editingNum) await setOrderEditingFlag(editingNum, false);
    ctx.session.step = undefined;
    ctx.session.draft = undefined;
    ctx.session._editingOrderNum = undefined;
    ctx.session._editingStatus = undefined;
    ctx.session._finishMode = false;
    ctx.session.expenseTemp = undefined;
    ctx.session._expenseArticles = undefined;
    return showMainMenu(ctx);
  }
  if (data === "back_summary") { ctx.session._editMode = false; return showSummary(ctx); }
  if (data === "back_phone") return askPhone(ctx);
  if (data === "back_address") return askAddress(ctx);
  if (data === "back_city") return askCity(ctx);
  if (data === "back_responsible") return askResponsible(ctx);
  if (data === "back_date") return askDate(ctx);
  if (data === "back_time") return askTime(ctx);
  if (data === "back_comment") return askComment(ctx);
  if (data === "back_works") {
    ctx.session.step = undefined;
    ctx.session._editingWorkPriceIdx = undefined;
    return askWorksMenu(ctx);
  }
  if (data === "back_materials") {
    ctx.session.step = undefined;
    ctx.session._editingMatPriceIdx = undefined;
    ctx.session._editingMatCostIdx = undefined;
    return askMaterialsMenu(ctx);
  }
  if (data === "back_salary") return askSalaryMenu(ctx);
  if (data === "back_transport") return askTransport(ctx);
  if (data === "back_ops") return askOpsMenu(ctx);

  if (data.startsWith("tm_")) {
    ctx.session.draft.time = data.replace("tm_", "");
    if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
    return askComment(ctx);
  }

  if (data === "skip_comment") {
    ctx.session.draft.comment = "";
    if (ctx.session._editMode) return showSummary(ctx);
    return askTransport(ctx);
  }
  if (data === "skip_mileage") {
    ctx.session.draft.mileage = "";
    if (ctx.session._editMode) return showSummary(ctx);
    return askWorksMenu(ctx);
  }

  if (data.startsWith("addr_page_")) {
    ctx.session._page = parseInt(data.replace("addr_page_", ""), 10);
    return showAddressButtons(ctx, true);
  }
  if (data.startsWith("addr_")) {
    const idx = parseInt(data.replace("addr_", ""), 10);
    const picked = ctx.session._addressList?.[idx] || "";
    ctx.session.draft.address = picked;
    const row = ctx.session._addressRows?.[idx];
    const lookupField = (r: Record<string, string> | undefined, name: string): string => {
      if (!r) return "";
      const target = name.trim().toLowerCase();
      for (const k of Object.keys(r)) {
        if (k.trim().toLowerCase() === target) return (r[k] || "").trim();
      }
      return "";
    };
    let knownCity = lookupField(row, "Город");
    if (!knownCity && ctx.session.draft.phone && picked) {
      try {
        knownCity = await getCityForPhoneAddress(ctx.session.draft.phone, picked);
      } catch (e: any) {
        console.error("addr_ city lookup error:", e?.message || e);
      }
    }
    if (knownCity) {
      ctx.session.draft.city = knownCity;
      if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
      return askResponsible(ctx);
    }
    if (ctx.session._editMode) return showSummary(ctx);
    return askCity(ctx);
  }
  if (data.startsWith("ci_page_")) {
    ctx.session._page = parseInt(data.replace("ci_page_", ""), 10);
    return showCityButtons(ctx, true);
  }
  if (data.startsWith("ci_")) {
    const idx = parseInt(data.replace("ci_", ""), 10);
    ctx.session.draft.city = ctx.session._cityList?.[idx] || "";
    if (ctx.session._editMode) return showSummary(ctx);
    return askResponsible(ctx);
  }
  if (data === "resp_confirm") {
    const name = ctx.session._suggestedForeman || "";
    if (!name) return askResponsibleList(ctx);
    ctx.session.draft.responsible = name;
    ctx.session._suggestedForeman = undefined;
    ctx.session.step = undefined;
    if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
    return askDate(ctx);
  }
  if (data === "resp_change") {
    ctx.session._suggestedForeman = undefined;
    ctx.session.step = undefined;
    return askResponsibleList(ctx);
  }
  if (data.startsWith("re_page_")) {
    ctx.session._page = parseInt(data.replace("re_page_", ""), 10);
    return showResponsibleButtons(ctx, true);
  }
  if (data.startsWith("re_")) {
    const idx = parseInt(data.replace("re_", ""), 10);
    ctx.session.draft.responsible = ctx.session._respList?.[idx] || "";
    if (ctx.session._editMode) return showSummary(ctx);
    return askDate(ctx);
  }
  if (data.startsWith("sr_page_")) {
    ctx.session._page = parseInt(data.replace("sr_page_", ""), 10);
    return showSourceButtons(ctx, true);
  }
  if (data.startsWith("sr_")) {
    const idx = parseInt(data.replace("sr_", ""), 10);
    ctx.session.draft.source = ctx.session._sourceList?.[idx] || "";
    if (ctx.session._editMode) return showSummary(ctx);
    return askAddress(ctx);
  }
  if (data === "cal_noop") return;
  if (data === "cal_today") {
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, "0");
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    ctx.session.draft.date = `${dd}.${mm}.${now.getFullYear()}`;
    if (ctx.session._editMode) return showSummary(ctx);
    return askTime(ctx);
  }
  if (data.startsWith("cal_d_")) {
    ctx.session.draft.date = data.replace("cal_d_", "");
    if (ctx.session._editMode) return showSummary(ctx);
    return askTime(ctx);
  }
  if (data.startsWith("cal_prev_")) {
    const parts = data.replace("cal_prev_", "").split("_");
    let year = parseInt(parts[0], 10);
    let month = parseInt(parts[1], 10) - 1;
    if (month < 0) { month = 11; year--; }
    try { await ctx.editMessageReplyMarkup(buildCalendar(year, month).reply_markup); } catch {}
    return;
  }
  if (data.startsWith("cal_next_")) {
    const parts = data.replace("cal_next_", "").split("_");
    let year = parseInt(parts[0], 10);
    let month = parseInt(parts[1], 10) + 1;
    if (month > 11) { month = 0; year++; }
    try { await ctx.editMessageReplyMarkup(buildCalendar(year, month).reply_markup); } catch {}
    return;
  }

  if (data === "works_done") {
    if (ctx.session._editMode) return showSummary(ctx);
    return askMaterialsMenu(ctx);
  }
  if (data === "materials_done") {
    if (ctx.session._editMode) return showSummary(ctx);
    const role = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
    const isMasterRole = role === "Мастер" || role === "Наемник";
    if (isMasterRole) {
      // У мастера/наемника после материалов — сразу выбор исполнителей, без меню ЗП
      return askSelectExecutors(ctx);
    }
    return askSalaryMenu(ctx);
  }
  if (data === "salary_done") {
    if (ctx.session._editMode) return showSummary(ctx);
    return askOpsMenu(ctx);
  }
  if (data === "save_now") {
    return showSummary(ctx);
  }
  if (data === "keep_price") {
    return askMaterialShop(ctx);
  }
  if (data === "ops_done") return showSummary(ctx);
  if (data === "add_work") return askWorkCategory(ctx);
  if (data === "work_search") {
    ctx.session.step = "work_search_query";
    return sendAndTrack(
      ctx,
      "🔍 Введите <b>часть названия работы</b> (например: <i>Унитаз</i>):",
      Markup.inlineKeyboard([backButton("back_works")]),
    );
  }
  if (data === "add_material") return askMaterialSelect(ctx);
  if (data === "add_salary") return askSalaryEmployee(ctx);
  if (data === "add_bonus") return askBonusEmployee(ctx);
  if (data === "add_penalty") return askPenaltyEmployee(ctx);
  if (data === "add_op") return askOpAmount(ctx);
  if (data === "clear_works") { ctx.session.draft.works = []; return askWorksMenu(ctx); }
  if (data === "clear_materials") { ctx.session.draft.materials = []; return askMaterialsMenu(ctx); }
  if (data === "clear_ops") { ctx.session.draft.operations = []; return askOpsMenu(ctx); }
  if (data.startsWith("rmw_")) {
    const i = parseInt(data.replace("rmw_", ""), 10);
    if (ctx.session.draft.works && i >= 0 && i < ctx.session.draft.works.length) {
      ctx.session.draft.works.splice(i, 1);
    }
    return askWorksMenu(ctx);
  }
  if (data.startsWith("rmm_")) {
    const i = parseInt(data.replace("rmm_", ""), 10);
    if (ctx.session.draft.materials && i >= 0 && i < ctx.session.draft.materials.length) {
      ctx.session.draft.materials.splice(i, 1);
    }
    return askMaterialsMenu(ctx);
  }
  if (data.startsWith("rms_")) {
    const i = parseInt(data.replace("rms_", ""), 10);
    if (ctx.session.draft.salary && i >= 0 && i < ctx.session.draft.salary.length) {
      ctx.session.draft.salary.splice(i, 1);
    }
    return askSalaryMenu(ctx);
  }
  if (data.startsWith("rmo_")) {
    const i = parseInt(data.replace("rmo_", ""), 10);
    if (ctx.session.draft.operations && i >= 0 && i < ctx.session.draft.operations.length) {
      ctx.session.draft.operations.splice(i, 1);
    }
    return askOpsMenu(ctx);
  }
  if (data === "clear_salary") {
    ctx.session.draft.salary = [];
    ctx.session._selectedExecutors = [];
    ctx.session._executorList = [];
    return askSalaryMenu(ctx);
  }

  if (data.startsWith("wc_page_")) {
    ctx.session._page = parseInt(data.replace("wc_page_", ""), 10);
    return showCategoryButtons(ctx, true);
  }
  if (data.startsWith("wc_")) {
    const idx = parseInt(data.replace("wc_", ""), 10);
    ctx.session.worksTemp.category = ctx.session._catList?.[idx] || "";
    return askWorkSelect(ctx);
  }
  if (data.startsWith("wi_page_")) {
    ctx.session._page = parseInt(data.replace("wi_page_", ""), 10);
    return showWorkButtons(ctx, true);
  }
  if (data.startsWith("wi_")) {
    const idx = parseInt(data.replace("wi_", ""), 10);
    const wl = ctx.session._worksList || [];
    const w = wl[idx];
    if (!w) return sendAndTrack(ctx, "Ошибка: работа не найдена.");
    // Категория берётся из выбранной работы (важно для поиска по всем категориям)
    if (w["Категория"]) ctx.session.worksTemp.category = w["Категория"];
    ctx.session.worksTemp.name = w["Название работы"];
    ctx.session.worksTemp.unit = w["Ед. изм."] || "компл.";
    ctx.session.worksTemp.price =
      w["Стоимость"]?.replace(/\s/g, "").replace(",", ".") || "0";
    ctx.session.worksTemp.priceOverride = false;
    // Руководителю — подтвердить цену из таблицы или ввести свою
    if (isManagerRole(ctx.session.employee)) {
      ctx.session.step = "work_price_new";
      return sendAndTrack(
        ctx,
        `<b>${w["Название работы"]}</b>\nЕд: ${w["Ед. изм."]}\nЦена из таблицы: <b>${w["Стоимость"]}₽</b>\n\nОтправьте свою цену или нажмите «Подтвердить»:`,
        Markup.inlineKeyboard([
          [Markup.button.callback(`✅ Подтвердить (${w["Стоимость"]}₽)`, "wpx_table")],
          backButton("back_works"),
        ]),
      );
    }
    ctx.session.step = "work_quantity";
    return sendAndTrack(
      ctx,
      `Введите количество для "<b>${w["Название работы"]}</b>" (ед: ${w["Ед. изм."]}, цена: ${w["Стоимость"]}):\n(или отправьте 1)`,
      Markup.inlineKeyboard([backButton("back_works")])
    );
  }
  if (data === "wpx_table") {
    ctx.session.worksTemp.priceOverride = false;
    ctx.session.step = "work_quantity";
    return sendAndTrack(
      ctx,
      `Введите количество для "<b>${ctx.session.worksTemp.name}</b>":\n(или отправьте 1)`,
      Markup.inlineKeyboard([backButton("back_works")]),
    );
  }
  if (data.startsWith("wact_")) {
    const idx = parseInt(data.replace("wact_", ""), 10);
    return showWorkActions(ctx, idx);
  }
  if (data.startsWith("wpr_")) {
    const idx = parseInt(data.replace("wpr_", ""), 10);
    const w = ctx.session.draft?.works?.[idx];
    if (!w) return sendAndTrack(ctx, "Ошибка: работа не найдена.");
    ctx.session._editingWorkPriceIdx = idx;
    ctx.session.step = "work_price_existing";
    return sendAndTrack(
      ctx,
      `✏️ Редактирование цены работы:\n<b>${w.name}</b>\nТекущая цена: ${w.price}₽\n\nВведите новую цену (₽ за 1 ${w.unit || "ед."}):`,
      Markup.inlineKeyboard([backButton("back_works")]),
    );
  }
  if (data.startsWith("mact_")) {
    const idx = parseInt(data.replace("mact_", ""), 10);
    return showMaterialActions(ctx, idx);
  }
  if (data.startsWith("mpr_")) {
    const idx = parseInt(data.replace("mpr_", ""), 10);
    const m = ctx.session.draft?.materials?.[idx];
    if (!m) return sendAndTrack(ctx, "Ошибка: материал не найден.");
    ctx.session._editingMatPriceIdx = idx;
    ctx.session.step = "material_price_existing";
    return sendAndTrack(
      ctx,
      `✏️ Редактирование цены материала:\n<b>${m.name}</b>\nТекущая цена: ${m.price}₽\n\nВведите новую цену (₽ за 1 ${m.unit || "ед."}):`,
      Markup.inlineKeyboard([backButton("back_materials")]),
    );
  }
  if (data.startsWith("mco_")) {
    if (!isManagerRole(ctx.session.employee)) return;
    const idx = parseInt(data.replace("mco_", ""), 10);
    const m = ctx.session.draft?.materials?.[idx];
    if (!m) return sendAndTrack(ctx, "Ошибка: материал не найден.");
    ctx.session._editingMatCostIdx = idx;
    ctx.session.step = "material_cost_existing";
    return sendAndTrack(
      ctx,
      `💰 Редактирование себестоимости:\n<b>${m.name}</b>\nТекущая себес: ${m.cost || m.priceWithDiscount || "—"}₽\n\nВведите новую себестоимость (₽ за 1 ${m.unit || "ед."}):`,
      Markup.inlineKeyboard([backButton("back_materials")]),
    );
  }
  if (data.startsWith("tr_page_")) {
    ctx.session._page = parseInt(data.replace("tr_page_", ""), 10);
    return showTransportButtons(ctx, true);
  }
  if (data === "tr_custom") {
    ctx.session.step = "transport_custom";
    return sendAndTrack(
      ctx,
      "Введите <b>сумму за транспорт</b> целиком:",
      Markup.inlineKeyboard([backButton("back_transport")])
    );
  }
  if (data.startsWith("tr_")) {
    const idx = parseInt(data.replace("tr_", ""), 10);
    if (idx === -1) {
      ctx.session.draft.transport = "";
      ctx.session.draft.mileage = "";
      ctx.session.draft.tripCost = "";
      if (ctx.session._editMode) return showSummary(ctx);
      return askWorksMenu(ctx);
    }
    const trRow = ctx.session._transportList?.[idx];
    ctx.session.draft.transport = trRow?.transport || "";
    const fix = parseFloat((trRow?.fix || "0").replace(/\s/g, "").replace(",", "."));
    ctx.session.draft.tripCost = String(fix);
    ctx.session.step = "mileage";
    return sendAndTrack(
      ctx,
      `🚗 ${trRow?.transport}\nФикс: <b>${fix}₽</b>\n\nВведите километраж (или пропустите, если только фикс):`,
      Markup.inlineKeyboard([
        [Markup.button.callback("⏩ Пропустить (только фикс)", "skip_mileage")],
        backButton("back_transport"),
      ])
    );
  }
  if (data.startsWith("ml_page_")) {
    ctx.session._page = parseInt(data.replace("ml_page_", ""), 10);
    return showMaterialButtons(ctx, true);
  }
  if (data.startsWith("ml_")) {
    const idx = parseInt(data.replace("ml_", ""), 10);
    const ml = ctx.session._materialsList || [];
    if (idx >= 0 && idx < ml.length) {
      const m = ml[idx];
      ctx.session.materialsTemp.name = m["Материал"];
      ctx.session.materialsTemp.unit = m["Ед. изм."] || "шт.";
      ctx.session.materialsTemp.price =
        m["Стоимость продажи"]?.replace(/\s/g, "").replace(",", ".") || "0";
      ctx.session._materialsList = undefined;
      const role = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
      if (role === "Диспетчер") {
        ctx.session.materialsTemp.shop = "Склад";
        ctx.session.materialsTemp.discount = "";
      }
      ctx.session.step = "material_quantity";
      return sendAndTrack(
        ctx,
        `✅ ${m["Материал"]} (${m["Стоимость продажи"]}₽/${m["Ед. изм."]})\nВведите <b>количество</b>:`,
        Markup.inlineKeyboard([backButton("back_materials")])
      );
    }
  }
  if (data.startsWith("ms_page_")) {
    ctx.session._page = parseInt(data.replace("ms_page_", ""), 10);
    return showShopButtons(ctx, true);
  }
  if (data.startsWith("ms_")) {
    const idx = parseInt(data.replace("ms_", ""), 10);
    const shopRow = idx === -1 ? null : ctx.session._shopRows?.[idx];
    const shop = shopRow?.shop || "";
    const discount = shopRow?.discount || "";
    ctx.session.materialsTemp.shop = shop;
    ctx.session.materialsTemp.discount = discount;

    if (discount) {
      const pct = parseFloat(discount.replace("%", "").replace(",", ".")) / 100;
      const price = parseFloat(ctx.session.materialsTemp.price || "0");
      ctx.session.materialsTemp.priceWithDiscount = String(
        Math.round(price * (1 - pct) * 100) / 100
      );
    }

    const mt = ctx.session.materialsTemp;
    const role = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
    const isWarehouse = (mt.shop || "").toLowerCase().includes("склад");
    if (role === "Руководитель" && isWarehouse) {
      ctx.session.step = "material_cost_override";
      const qty = parseFloat((mt.quantity || "1").toString().replace(/\s/g, "").replace(",", ".")) || 1;
      let fifoText = "";
      try {
        const fifo = await computeWarehouseFifoCost(mt.name, qty, ctx.session.draft?.city || "");
        if (fifo.unitCost > 0) fifoText = `\n\nFIFO себестоимость (расчётная): <b>${fifo.unitCost.toFixed(2)}₽</b> за ед.`;
      } catch {}
      return sendAndTrack(
        ctx,
        `💰 <b>Себестоимость со склада</b>\n\nМатериал: ${mt.name}\nКол-во: ${mt.quantity} ${mt.unit}${fifoText}\n\nВведите себестоимость <b>за единицу</b> (₽) или нажмите <i>Пропустить</i> — будет рассчитана по FIFO автоматически.`,
        Markup.inlineKeyboard([[Markup.button.callback("⏭ Пропустить (FIFO)", "mat_cost_skip")]]),
      );
    }
    ctx.session.draft.materials.push({
      name: mt.name,
      unit: mt.unit,
      quantity: mt.quantity,
      price: mt.price,
      priceWithDiscount: mt.priceWithDiscount || mt.price,
      shop: mt.shop,
      discount: mt.discount || "",
    });
    ctx.session.materialsTemp = {};
    return askReceiptForLastMaterial(ctx);
  }
  if (data === "mat_cost_skip") {
    const mt = ctx.session.materialsTemp;
    ctx.session.draft.materials.push({
      name: mt.name,
      unit: mt.unit,
      quantity: mt.quantity,
      price: mt.price,
      priceWithDiscount: mt.priceWithDiscount || mt.price,
      shop: mt.shop,
      discount: mt.discount || "",
    });
    ctx.session.materialsTemp = {};
    ctx.session.step = undefined;
    return askReceiptForLastMaterial(ctx);
  }
  if (data === "receipt_skip") {
    ctx.session.step = undefined;
    return askMaterialsMenu(ctx);
  }
  if (data === "confirm_order") return handleConfirmOrder(ctx);
  if (data === "confirm_order_refusal") return handleConfirmOrder(ctx, "Отказ");
  if (data === "confirm_order_done97") return handleConfirmOrder(ctx, "Сделано 97%");
  if (data === "cancel_order") {
    ctx.session.step = undefined;
    ctx.session.draft = undefined;
    const editingNum = ctx.session._editingOrderNum;
    if (editingNum) {
      try { await setOrderEditingFlag(editingNum, false); } catch {}
    }
    ctx.session._editingOrderNum = undefined;
    ctx.session._editingStatus = undefined;
    return showMainMenu(ctx, editingNum ? "↩️ Редактирование отменено." : "❌ Заявка отменена.");
  }
  if (data.startsWith("we_")) {
    const exec = data.replace("we_", "");
    const wt = ctx.session.worksTemp;
    ctx.session.draft.works.push({
      category: wt.category,
      name: wt.name,
      quantity: wt.quantity,
      unit: wt.unit,
      price: wt.price,
      executor: exec === "m" ? "Мастер" : "Наемник",
      priceOverride: !!wt.priceOverride,
    });
    ctx.session.worksTemp = {};
    return askWorksMenu(ctx);
  }
  if (data.startsWith("oa_page_")) {
    ctx.session._page = parseInt(data.replace("oa_page_", ""), 10);
    return showAccountButtons(ctx, true);
  }
  if (data.startsWith("oa_")) {
    const idx = parseInt(data.replace("oa_", ""), 10);
    ctx.session.opsTemp.account = ctx.session._accountList?.[idx] || "";
    return askOpDate(ctx);
  }
  if (data === "opd_today") {
    const now = new Date();
    const d = `${String(now.getDate()).padStart(2, "0")}.${String(now.getMonth() + 1).padStart(2, "0")}.${now.getFullYear()}`;
    return finalizeOp(ctx, d);
  }
  if (data === "opd_order") {
    return finalizeOp(ctx, ctx.session.draft.date);
  }
  if (data.startsWith("opd_")) {
    const dateStr = data.replace("opd_", "");
    return finalizeOp(ctx, dateStr);
  }
  if (data.startsWith("opc_prev_") || data.startsWith("opc_next_")) {
    const parts = data.split("_");
    let y = parseInt(parts[2], 10);
    let m = parseInt(parts[3], 10);
    if (data.startsWith("opc_prev_")) { m--; if (m < 0) { m = 11; y--; } }
    else { m++; if (m > 11) { m = 0; y++; } }
    return askOpDate(ctx, y, m);
  }
  if (data.startsWith("opc_d_")) {
    const dateStr = data.replace("opc_d_", "");
    return finalizeOp(ctx, dateStr);
  }
  if (data === "opc_noop") return ctx.answerCbQuery();
  if (data === "salary_auto") return autoCalcSalary(ctx);
  if (data === "exec_select") return askSelectExecutors(ctx);
  if (data === "finish_pick_executors") {
    ctx.session._editMode = true;
    return askSelectExecutors(ctx);
  }
  if (data.startsWith("ex_page_")) {
    ctx.session._page = parseInt(data.replace("ex_page_", ""), 10);
    return showExecutorSelection(ctx, true);
  }
  if (data.startsWith("ex_")) {
    const idx = parseInt(data.replace("ex_", ""), 10);
    const empList = ctx.session._executorList || [];
    const emp = empList[idx];
    if (!emp) return;
    const selected = ctx.session._selectedExecutors || [];
    const alreadyIdx = selected.findIndex((s) => s["Сотрудник"] === emp["Сотрудник"]);
    if (alreadyIdx >= 0) {
      selected.splice(alreadyIdx, 1);
    } else {
      selected.push(emp);
    }
    ctx.session._selectedExecutors = selected;
    return showExecutorSelection(ctx);
  }
  if (data === "exec_done") {
    const role = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
    const isProrab = role === "Прораб";
    const isMasterRole = role === "Мастер" || role === "Наемник";
    const skipSalaryMenu = ctx.session._finishMode || isProrab || isMasterRole;
    const wasEditMode = !!ctx.session._editMode;
    await autoCalcSalary(ctx, { showMenu: !skipSalaryMenu });
    if (skipSalaryMenu) {
      ctx.session._editMode = false;
      if (isMasterRole) {
        // Если попали сюда из showSummary (кнопка "Исполнители") — возвращаемся к отчёту
        if (wasEditMode) return showSummary(ctx);
        // Иначе — подтверждение списка исполнителей и переход к оплатам
        const execs = ctx.session._selectedExecutors || [];
        const lines = execs.length
          ? execs.map((e: any) => `  • ${e["Сотрудник"]} (${e["Должность"]})`).join("\n")
          : "  (исполнители не выбраны)";
        await sendAndTrack(ctx, `<b>Исполнители заявки:</b>\n${lines}`);
        return askOpsMenu(ctx);
      }
      return askOpsMenu(ctx);
    }
    return;
  }

  if (data.startsWith("se_")) {
    const idx = parseInt(data.replace("se_", ""), 10);
    const emps = ctx.session._empList || [];
    if (idx >= 0 && idx < emps.length) {
      ctx.session.salaryTemp = {
        employee: emps[idx]["Сотрудник"],
        role: emps[idx]["Должность"],
      };
      ctx.session.step = "salary_amount";
      return sendAndTrack(ctx, `Введите сумму ЗП для <b>${emps[idx]["Сотрудник"]}</b>:`,
        Markup.inlineKeyboard([backButton("back_salary")]));
    }
  }
  if (data.startsWith("be_")) {
    const idx = parseInt(data.replace("be_", ""), 10);
    const emps = ctx.session._empList || [];
    if (idx >= 0 && idx < emps.length) {
      ctx.session.salaryTemp = {
        employee: emps[idx]["Сотрудник"],
        role: emps[idx]["Должность"],
      };
      ctx.session.step = "bonus_amount";
      return sendAndTrack(ctx, `Введите сумму <b>премии</b> для <b>${emps[idx]["Сотрудник"]}</b>:`,
        Markup.inlineKeyboard([backButton("back_salary")]));
    }
  }
  if (data.startsWith("pe_")) {
    const idx = parseInt(data.replace("pe_", ""), 10);
    const emps = ctx.session._empList || [];
    if (idx >= 0 && idx < emps.length) {
      ctx.session.salaryTemp = {
        employee: emps[idx]["Сотрудник"],
        role: emps[idx]["Должность"],
      };
      ctx.session.step = "penalty_amount";
      return sendAndTrack(ctx, `Введите сумму <b>штрафа</b> для <b>${emps[idx]["Сотрудник"]}</b>:`,
        Markup.inlineKeyboard([backButton("back_salary")]));
    }
  }

  if (data === "edit_phone") { ctx.session._editMode = true; return askPhone(ctx); }
  if (data === "edit_address") { ctx.session._editMode = true; return askAddress(ctx); }
  if (data === "edit_city") { ctx.session._editMode = true; return askCity(ctx); }
  if (data === "edit_responsible") { ctx.session._editMode = true; return askResponsible(ctx); }
  if (data === "edit_date") { ctx.session._editMode = true; return askDate(ctx); }
  if (data === "edit_time") { ctx.session._editMode = true; return askTime(ctx); }
  if (data === "edit_comment") { ctx.session._editMode = true; return askComment(ctx); }
  if (data === "edit_works") { ctx.session._editMode = true; return askWorksMenu(ctx); }
  if (data === "edit_materials") { ctx.session._editMode = true; return askMaterialsMenu(ctx); }
  if (data === "edit_salary") { ctx.session._editMode = true; return askSalaryMenu(ctx); }
  if (data === "edit_transport") { ctx.session._editMode = true; return askTransport(ctx); }
  if (data === "edit_ops") { ctx.session._editMode = true; return askOpsMenu(ctx); }
  if (data === "edit_markup") {
    ctx.session._editMode = true;
    ctx.session.step = "ask_markup_pct";
    return sendAndTrack(ctx, "📈 Введите процент наценки (например, 15 или 12.5). Введите 0 чтобы убрать.");
  }
});

async function handlePhone(ctx: BotContext, phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 10) {
    return sendAndTrack(ctx, "❌ Некорректный номер. Введите ещё раз:");
  }
  const normalizedPhone = normalizePhoneTo8(phone);
  ctx.session.draft.phone = normalizedPhone;

  const client = await findClientByPhone(normalizedPhone);
  if (client) {
    ctx.session.draft.clientName = client["Клиент"];
    ctx.session.draft.source = client["Источник"] || "";
    await applyJurLicoSurcharge(ctx, client);
    const tipKey = Object.keys(client).find(
      (k) => k.trim().toLowerCase() === "тип клиента",
    );
    const tip = tipKey ? client[tipKey] : "";
    const surchargeNote = ctx.session.draft.surchargePercent
      ? `\n📈 Наценка: <b>${ctx.session.draft.surchargePercent}%</b> (Юр. лицо)`
      : "";
    await sendAndTrack(
      ctx,
      `✅ Клиент найден: <b>${client["Клиент"]}</b>\nИсточник: ${client["Источник"] || "—"}${tip ? `\nТип: ${tip}` : ""}${surchargeNote}`
    );
    if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
    return askAddress(ctx);
  }

  await applyJurLicoSurcharge(ctx, undefined);
  ctx.session.step = "client_name";
  return sendAndTrack(ctx, "Клиент не найден. Введите <b>ФИО клиента</b>:",
    Markup.inlineKeyboard([backButton("back_phone")]));
}

async function handleClientName(ctx: BotContext, name: string) {
  ctx.session.draft.clientName = name;
  const lists = await getLists();
  const sources = (lists["Источники привлечения"] || []).slice();

  if (sources.length) {
    ctx.session._sourceList = sources;
    ctx.session._page = 0;
    return showSourceButtons(ctx);
  }
  ctx.session.step = "source";
  return sendAndTrack(ctx, "Введите <b>источник</b> клиента:",
    Markup.inlineKeyboard([backButton("back_phone")]));
}

async function showSourceButtons(ctx: BotContext, edit = false) {
  const sources = ctx.session._sourceList || [];
  const page = ctx.session._page || 0;

  const items = sources.map((s, i) => ({
    label: s,
    callback: `sr_${i}`,
  }));

  const buttons = paginateButtons(items, page, "sr_", [
    backButton("back_phone"),
  ]);

  ctx.session.step = "source";
  const text = "Выберите <b>источник</b> или введите свой:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function handleSource(ctx: BotContext, source: string) {
  ctx.session.draft.source = source;
  if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
  return askAddress(ctx);
}

async function askAddress(ctx: BotContext) {
  const addresses = await getAddressesByPhone(ctx.session.draft.phone);
  const addrList: string[] = [];
  const addrRows: Record<string, string>[] = [];

  if (addresses.length) {
    for (const a of addresses) {
      addrList.push(a["Адрес"]);
      addrRows.push(a);
    }
  }
  ctx.session._addressList = addrList;
  ctx.session._addressRows = addrRows;
  ctx.session._page = 0;
  return showAddressButtons(ctx);
}

async function showAddressButtons(ctx: BotContext, edit = false) {
  const addrList = ctx.session._addressList || [];
  const page = ctx.session._page || 0;

  const items = addrList.map((a, i) => ({
    label: `📍 ${a}`,
    callback: `addr_${i}`,
  }));

  const extra = [
    backButton(ctx.session._editMode ? "back_summary" : "back_phone"),
  ];

  const buttons = paginateButtons(items, page, "addr_", extra);

  ctx.session.step = "address_input";
  const text = "Шаг 2/10: Выберите <b>адрес</b> из списка или введите новый:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function handleAddressInput(ctx: BotContext, address: string) {
  ctx.session.draft.address = address;
  let knownCity = "";
  if (ctx.session.draft.phone && address) {
    try {
      knownCity = await getCityForPhoneAddress(ctx.session.draft.phone, address);
    } catch (e: any) {
      console.error("handleAddressInput city lookup error:", e?.message || e);
    }
  }
  if (knownCity) {
    ctx.session.draft.city = knownCity;
    if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
    return askResponsible(ctx);
  }
  if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
  return askCity(ctx);
}

async function askCity(ctx: BotContext) {
  const lists = await getLists();
  const cities = (lists["Города"] || []).slice().sort((a, b) => a.localeCompare(b, "ru"));
  ctx.session._cityList = cities;
  ctx.session._page = 0;
  return showCityButtons(ctx);
}

async function showCityButtons(ctx: BotContext, edit = false) {
  const cities = ctx.session._cityList || [];
  const page = ctx.session._page || 0;

  const items = cities.map((c, i) => ({
    label: c,
    callback: `ci_${i}`,
  }));

  const buttons = paginateButtons(items, page, "ci_", [
    backButton(ctx.session._editMode ? "back_summary" : "back_address"),
  ]);

  ctx.session.step = "city";
  const text = "Шаг 3/10: Выберите <b>город</b>:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function handleCity(ctx: BotContext, city: string) {
  ctx.session.draft.city = city;
  if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
  return askResponsible(ctx);
}

async function askResponsible(ctx: BotContext) {
  const city = ctx.session.draft.city;

  // Если в городе есть Прораб — сначала шаг подтверждения
  const foreman = await getForemanByCity(city).catch(() => undefined);
  if (foreman && (foreman["Сотрудник"] || "").trim()) {
    const name = (foreman["Сотрудник"] || "").trim();
    ctx.session._suggestedForeman = name;
    ctx.session.step = "responsible_confirm";
    return sendAndTrack(
      ctx,
      `👷 Ответственный по городу <b>${city}</b>:\n<b>${name}</b> (Прораб)\n\nПодтвердить?`,
      Markup.inlineKeyboard([
        [Markup.button.callback("✅ Подтвердить", "resp_confirm")],
        [Markup.button.callback("👤 Выбрать другого", "resp_change")],
        backButton(ctx.session._editMode ? "back_summary" : "back_city"),
      ]),
    );
  }

  return askResponsibleList(ctx);
}

async function askResponsibleList(ctx: BotContext) {
  const city = ctx.session.draft.city;
  let employees = await getEmployeesByCity(city);
  const foremen = employees.filter((e) => e["Должность"] === "Прораб");
  const masters = employees.filter((e) => e["Должность"] === "Мастер");

  const all = [...foremen, ...masters];
  if (all.length === 0) {
    const allEmps = await getEmployees();
    all.push(
      ...allEmps.filter((e) =>
        ["Прораб", "Мастер", "Руководитель"].includes(e["Должность"])
      )
    );
  }

  all.sort((a, b) => (a["Сотрудник"] || "").localeCompare(b["Сотрудник"] || "", "ru"));
  const respNames = all.map((e) => e["Сотрудник"]);
  ctx.session._respList = respNames;
  ctx.session._respLabels = all.map((e) => `${e["Сотрудник"]} (${e["Должность"]})`);
  ctx.session._page = 0;
  return showResponsibleButtons(ctx);
}

async function showResponsibleButtons(ctx: BotContext, edit = false) {
  const labels = ctx.session._respLabels || [];
  const page = ctx.session._page || 0;

  const items = labels.map((l, i) => ({
    label: l,
    callback: `re_${i}`,
  }));

  const buttons = paginateButtons(items, page, "re_", [
    backButton(ctx.session._editMode ? "back_summary" : "back_city"),
  ]);

  ctx.session.step = "responsible";
  const text = "Шаг 4/10: Выберите <b>ответственного</b>:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

const MONTH_NAMES_RU = [
  "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
  "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь",
];
const DAY_NAMES_RU = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

async function askExpenseAccount(ctx: BotContext) {
  const lists = await getLists();
  const accounts = (lists["Счета"] || []).slice().sort((a, b) => a.localeCompare(b, "ru"));
  ctx.session._accountList = accounts;
  ctx.session._page = 0;
  return showExpenseAccountButtons(ctx);
}

async function showExpenseAccountButtons(ctx: BotContext, edit = false) {
  const accounts = ctx.session._accountList || [];
  const page = ctx.session._page || 0;
  const items = accounts.map((a, i) => ({ label: a, callback: `exp_acc_${i}` }));
  const buttons = paginateButtons(items, page, "exp_acc_", [
    [Markup.button.callback("❌ Отмена", "expense_cancel")],
  ]);
  const text = "Выберите <b>счёт</b>:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function askExpenseDate(ctx: BotContext) {
  const now = new Date();
  const todayLabel = `${String(now.getDate()).padStart(2, "0")}.${String(now.getMonth() + 1).padStart(2, "0")}.${now.getFullYear()}`;
  const calRows = buildCalendar(now.getFullYear(), now.getMonth(), "expd").reply_markup.inline_keyboard;
  return sendAndTrack(
    ctx,
    "Выберите <b>дату операции</b>:",
    Markup.inlineKeyboard([
      [Markup.button.callback(`📅 Сегодня (${todayLabel})`, "expd_today_btn")],
      ...calRows,
      [Markup.button.callback("❌ Отмена", "expense_cancel")],
    ]),
  );
}

async function askExpenseArticle(ctx: BotContext) {
  const articles = await getProrabExpenseArticles();
  if (!articles.length) {
    await ctx.reply("⚠️ Нет доступных статей расходов для прораба. Проверьте настройки в таблице.");
    ctx.session.expenseTemp = undefined;
    return showMainMenu(ctx);
  }
  ctx.session._expenseArticles = articles;
  ctx.session._page = 0;
  return showExpenseArticleButtons(ctx);
}

async function showExpenseArticleButtons(ctx: BotContext, edit = false) {
  const articles = ctx.session._expenseArticles || [];
  const page = ctx.session._page || 0;
  const items = articles.map((a, i) => ({ label: a, callback: `exp_art_${i}` }));
  const buttons = paginateButtons(items, page, "exp_art_", [
    [Markup.button.callback("❌ Отмена", "expense_cancel")],
  ]);
  const text = "Выберите <b>статью расхода</b>:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function saveExpense(ctx: BotContext) {
  const e = ctx.session.expenseTemp;
  const emp = ctx.session.employee;
  if (!e || !e.amount || !e.account || !e.date || !e.article) {
    await ctx.reply("❌ Не все поля заполнены.");
    return showMainMenu(ctx);
  }
  await ctx.reply("⏳ Сохраняю расход...");
  try {
    const amountNum = parseFloat(e.amount.replace(/\s/g, "").replace(",", "."));
    const amountStr = isNaN(amountNum) ? e.amount : amountNum.toFixed(2).replace(".", ",");
    await appendOperationByHeader({
      "Дата операции": e.date,
      "Сумма": amountStr,
      "Счет": e.account,
      "Статья": e.article,
      "Ответственный": emp?.["Сотрудник"] || "",
      "Комментарий": e.comment || "",
    });
    ctx.session.expenseTemp = undefined;
    ctx.session.step = undefined;
    return showMainMenu(
      ctx,
      `✅ Расход сохранён:\n💰 ${amountStr}₽ • ${e.article}\n📅 ${e.date} • ${e.account}` +
        (e.comment ? `\n💬 ${e.comment}` : ""),
    );
  } catch (err: any) {
    console.error("saveExpense error:", err);
    await ctx.reply(`❌ Ошибка сохранения: ${err.message}`);
    return showMainMenu(ctx);
  }
}

function todayStr(): string {
  return new Date().toLocaleDateString("ru-RU", {
    day: "2-digit", month: "2-digit", year: "numeric",
  });
}

function buildCalendar(
  year: number,
  month: number,
  prefix = "cal",
  opts: { ordersSet?: Set<string>; dateStatuses?: Map<string, "red" | "yellow" | "gray"> } = {}
) {
  const rows: any[][] = [];
  const today = todayStr();

  rows.push([
    Markup.button.callback("◀", `${prefix}_prev_${year}_${month}`),
    Markup.button.callback(`${MONTH_NAMES_RU[month]} ${year}`, `${prefix}_noop`),
    Markup.button.callback("▶", `${prefix}_next_${year}_${month}`),
  ]);

  rows.push(DAY_NAMES_RU.map((d) => Markup.button.callback(d, `${prefix}_noop`)));

  const firstDay = new Date(year, month, 1);
  let startDow = firstDay.getDay();
  startDow = startDow === 0 ? 6 : startDow - 1;

  const daysInMonth = new Date(year, month + 1, 0).getDate();

  let week: any[] = [];
  for (let i = 0; i < startDow; i++) {
    week.push(Markup.button.callback(" ", `${prefix}_noop`));
  }

  const colorEmoji: Record<string, string> = { red: "🔴", yellow: "🟡", gray: "⚪️" };

  for (let day = 1; day <= daysInMonth; day++) {
    const dd = String(day).padStart(2, "0");
    const mm = String(month + 1).padStart(2, "0");
    const dateStr = `${dd}.${mm}.${year}`;
    const isToday = dateStr === today;
    const color = opts.dateStatuses?.get(dateStr);
    const hasOrders = !!color || opts.ordersSet?.has(dateStr);
    let label: string;
    if (color) {
      label = `${colorEmoji[color]}${day}`;
    } else if (isToday && hasOrders) label = `🟢${day}`;
    else if (isToday) label = `🔵${day}`;
    else if (hasOrders) label = `🟡${day}`;
    else if (opts.ordersSet || opts.dateStatuses) label = `·${day}·`;
    else label = String(day);
    week.push(Markup.button.callback(label, `${prefix}_d_${dateStr}`));
    if (week.length === 7) {
      rows.push(week);
      week = [];
    }
  }
  if (week.length > 0) {
    while (week.length < 7)
      week.push(Markup.button.callback(" ", `${prefix}_noop`));
    rows.push(week);
  }

  if (prefix === "cal") {
    rows.push([
      Markup.button.callback("📅 Сегодня", "cal_today"),
    ]);
  }
  if (prefix === "sele" || prefix === "selb") {
    rows.push([
      Markup.button.callback("🏠 Главное меню", "menu_home"),
    ]);
  }

  return Markup.inlineKeyboard(rows);
}

async function askDate(ctx: BotContext) {
  ctx.session.step = "date";
  const now = new Date();
  const cal = buildCalendar(now.getFullYear(), now.getMonth());
  const rows = [...cal.reply_markup.inline_keyboard];
  const backTarget = ctx.session._editMode ? "back_summary" : "back_responsible";
  rows.push(backButton(backTarget));
  return sendAndTrack(
    ctx,
    `Шаг 5/10: Выберите <b>дату исполнения</b>:`,
    Markup.inlineKeyboard(rows),
  );
}

async function handleDate(ctx: BotContext, text: string) {
  ctx.session.draft.date = text;
  if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
  return askTime(ctx);
}

async function askTime(ctx: BotContext) {
  ctx.session.step = "time";
  const timeButtons: any[][] = [];
  const hours = ["08:00", "09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00", "16:00", "17:00", "18:00", "19:00", "20:00"];
  for (let i = 0; i < hours.length; i += 4) {
    timeButtons.push(
      hours.slice(i, i + 4).map((h) => Markup.button.callback(h, `tm_${h}`))
    );
  }
  timeButtons.push(backButton(ctx.session._editMode ? "back_summary" : "back_date"));
  return sendAndTrack(
    ctx,
    `✅ Дата: <b>${ctx.session.draft.date}</b>\n\nШаг 6/10: Выберите <b>время</b> или введите своё (ЧЧ:ММ):`,
    Markup.inlineKeyboard(timeButtons)
  );
}

async function handleTime(ctx: BotContext, time: string) {
  ctx.session.draft.time = time;
  if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
  return askComment(ctx);
}

async function askComment(ctx: BotContext) {
  ctx.session.step = "comment";
  return sendAndTrack(
    ctx,
    "Шаг 7/10: Введите <b>комментарий</b>:",
    Markup.inlineKeyboard([
      [Markup.button.callback("⏩ Пропустить", "skip_comment")],
      backButton(ctx.session._editMode ? "back_summary" : "back_time"),
    ])
  );
}

async function handleComment(ctx: BotContext, text: string) {
  ctx.session.draft.comment = text;
  if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
  return askTransport(ctx);
}

async function askWorksMenu(ctx: BotContext) {
  const works = ctx.session.draft.works;
  let msg = "Шаг 9/10: <b>Работы</b>\n\n";
  if (works.length) {
    works.forEach((w: any, i: number) => {
      msg += `${i + 1}. ${w.name} — ${w.quantity} ${w.unit} × ${w.price}₽ (${w.executor})\n`;
    });
    msg += "\n";
  }

  const buttons: any[][] = [
    [Markup.button.callback("➕ Добавить работу", "add_work")],
  ];
  if (works.length) {
    works.forEach((w: any, i: number) => {
      const label = `${i + 1}. ${w.name}`.slice(0, 60);
      buttons.push([Markup.button.callback(label, `wact_${i}`)]);
    });
    buttons.push([Markup.button.callback("🗑 Очистить все работы", "clear_works")]);
  }
  const roleNowW = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
  const isManagerW = roleNowW === "Руководитель";
  buttons.push([Markup.button.callback("✅ Далее →", "works_done")]);
  if (!ctx.session._editMode && isManagerW) {
    buttons.push([Markup.button.callback("💾 Сохранить сразу", "save_now")]);
  }
  buttons.push(backButton(ctx.session._editMode ? "back_summary" : "back_transport"));

  return sendAndTrack(ctx, msg, Markup.inlineKeyboard(buttons));
}

async function showWorkActions(ctx: BotContext, idx: number) {
  const w = ctx.session.draft?.works?.[idx];
  if (!w) return askWorksMenu(ctx);
  const text = `<b>Работа №${idx + 1}</b>\n${w.name}\n${w.quantity} ${w.unit} × ${w.price}₽ (${w.executor})`;
  return sendAndTrack(
    ctx,
    text,
    Markup.inlineKeyboard([
      [Markup.button.callback("✏️ Изменить цену", `wpr_${idx}`)],
      [Markup.button.callback("🗑 Удалить", `rmw_${idx}`)],
      backButton("back_works"),
    ]),
  );
}

async function askWorkCategory(ctx: BotContext) {
  const city = ctx.session.draft.city;
  const categories = (await getWorkCategories(city)).slice();
  ctx.session._catList = categories;
  ctx.session._page = 0;
  return showCategoryButtons(ctx);
}

async function showCategoryButtons(ctx: BotContext, edit = false) {
  const categories = ctx.session._catList || [];
  const page = ctx.session._page || 0;

  const items = categories.map((c, i) => ({
    label: c,
    callback: `wc_${i}`,
  }));

  const buttons = paginateButtons(items, page, "wc_", [
    [Markup.button.callback("🔍 Поиск работы", "work_search")],
    backButton("back_works"),
  ]);

  ctx.session.step = "work_category";
  const text = "Выберите <b>категорию работ</b> или нажмите «Поиск»:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function handleWorkCategory(ctx: BotContext, text: string) {
  ctx.session.worksTemp.category = text;
  return askWorkSelect(ctx);
}

async function askWorkSelect(ctx: BotContext) {
  const category = ctx.session.worksTemp.category;
  const city = ctx.session.draft.city;
  const works = await getWorksByCategory(category, city);

  if (!works.length) {
    await sendAndTrack(
      ctx,
      `Работ по категории "${category}" в городе "${city}" не найдено.\nВведите <b>название работы</b> вручную:`,
      Markup.inlineKeyboard([backButton("back_works")])
    );
    ctx.session.step = "work_select";
    return;
  }

  works.sort((a, b) => (a["Название работы"] || "").localeCompare(b["Название работы"] || "", "ru"));
  ctx.session._worksList = works;
  ctx.session._page = 0;
  return showWorkButtons(ctx);
}

async function showWorkButtons(ctx: BotContext, edit = false) {
  const works = ctx.session._worksList || [];
  const page = ctx.session._page || 0;
  const category = ctx.session.worksTemp.category;

  const items = works.map((w, i) => ({
    label: `${w["Название работы"]} (${w["Стоимость"]})`,
    callback: `wi_${i}`,
  }));

  const buttons = paginateButtons(items, page, "wi_", [
    backButton("back_works"),
  ], 1);

  ctx.session.step = "work_select";
  const text = `Выберите <b>работу</b> (${category}):`;
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function handleWorkSelect(ctx: BotContext, text: string) {
  ctx.session.worksTemp.name = text;
  ctx.session.worksTemp.unit = "компл.";
  ctx.session.step = "work_quantity";
  return sendAndTrack(ctx, "Введите <b>стоимость</b> работы:",
    Markup.inlineKeyboard([backButton("back_works")]));
}

async function handleWorkQuantity(ctx: BotContext, text: string) {
  ctx.session.worksTemp.quantity = text;
  ctx.session.step = "work_executor";

  return sendAndTrack(
    ctx,
    "Кто выполняет работу?",
    Markup.inlineKeyboard([
      [Markup.button.callback("Мастер", "we_m")],
      [Markup.button.callback("Наемник", "we_n")],
      backButton("back_works"),
    ])
  );
}

async function handleWorkExecutor(ctx: BotContext, text: string) {
  const wt = ctx.session.worksTemp;
  ctx.session.draft.works.push({
    category: wt.category,
    name: wt.name,
    quantity: wt.quantity,
    unit: wt.unit,
    price: wt.price,
    executor: text,
    priceOverride: !!wt.priceOverride,
  });
  ctx.session.worksTemp = {};
  return askWorksMenu(ctx);
}

async function askMaterialsMenu(ctx: BotContext) {
  if (!ctx.session.draft) ctx.session.draft = { works: [], materials: [], salary: [], operations: [] } as any;
  if (!ctx.session.draft.materials) ctx.session.draft.materials = [];
  const materials = ctx.session.draft.materials;
  let msg = "Шаг 10/10: <b>Материалы</b>\n\n";
  if (materials.length) {
    materials.forEach((m: any, i: number) => {
      msg += `${i + 1}. ${m.name} — ${m.quantity} ${m.unit} × ${m.price}₽\n`;
    });
    msg += "\n";
  }

  const buttons: any[][] = [
    [Markup.button.callback("➕ Добавить материал", "add_material")],
  ];
  if (materials.length) {
    materials.forEach((m: any, i: number) => {
      const label = `${i + 1}. ${m.name}`.slice(0, 60);
      buttons.push([Markup.button.callback(label, `mact_${i}`)]);
    });
    buttons.push([Markup.button.callback("🗑 Очистить все материалы", "clear_materials")]);
  }
  buttons.push([Markup.button.callback("✅ Далее →", "materials_done")]);
  if (!ctx.session._editMode && isManagerRole(ctx.session.employee)) {
    buttons.push([Markup.button.callback("💾 Сохранить сразу", "save_now")]);
  }
  buttons.push(backButton(ctx.session._editMode ? "back_summary" : "back_works"));

  return sendAndTrack(ctx, msg, Markup.inlineKeyboard(buttons));
}

async function showMaterialActions(ctx: BotContext, idx: number) {
  const m = ctx.session.draft?.materials?.[idx];
  if (!m) return askMaterialsMenu(ctx);
  const isManager = isManagerRole(ctx.session.employee);
  let text = `<b>Материал №${idx + 1}</b>\n${m.name}\n${m.quantity} ${m.unit} × ${m.price}₽`;
  if (m.shop) text += `\nМагазин: ${m.shop}`;
  if (m.discount) text += ` (скидка ${m.discount})`;
  if (isManager && m.cost) text += `\nСебестоимость: ${m.cost}₽/${m.unit}`;
  const rows: any[][] = [
    [Markup.button.callback("✏️ Изменить цену", `mpr_${idx}`)],
  ];
  if (isManager) {
    rows.push([Markup.button.callback("💰 Изменить себес", `mco_${idx}`)]);
  }
  rows.push([Markup.button.callback("🗑 Удалить", `rmm_${idx}`)]);
  rows.push(backButton("back_materials"));
  return sendAndTrack(ctx, text, Markup.inlineKeyboard(rows));
}

async function askMaterialSelect(ctx: BotContext) {
  const allMaterials = await getMaterials();
  const role = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
  let filtered = allMaterials;
  if (role === "Диспетчер") {
    try {
      const stockNames = await getStockMaterialNames(ctx.session.draft?.city || "");
      filtered = allMaterials.filter((m) => stockNames.has((m["Материал"] || "").trim()));
    } catch (e) {
      console.error("askMaterialSelect: failed to load stock names", e);
    }
  }
  // Сохраняем порядок из таблицы (без сортировки по алфавиту)
  ctx.session._materialsList = filtered;
  ctx.session._page = 0;
  return showMaterialButtons(ctx);
}

async function showMaterialButtons(ctx: BotContext, edit = false) {
  const found = ctx.session._materialsList || [];
  const page = ctx.session._page || 0;

  const items = found.map((m, i) => ({
    label: `${m["Материал"]} (${m["Стоимость продажи"]}₽)`,
    callback: `ml_${i}`,
  }));

  const buttons = paginateButtons(items, page, "ml_", [
    backButton("back_materials"),
  ], 1);

  ctx.session.step = "material_pick";
  const text = `<b>Выберите материал</b> (${found.length}):`;
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function handleMaterialQuantity(ctx: BotContext, text: string) {
  ctx.session.materialsTemp.quantity = text;
  ctx.session._materialsList = undefined;
  if (!ctx.session.materialsTemp.price) {
    ctx.session.step = "material_price";
    return sendAndTrack(ctx, "Введите <b>цену за единицу</b>:",
      Markup.inlineKeyboard([backButton("back_materials")]));
  }
  ctx.session.step = "material_custom_price";
  return sendAndTrack(
    ctx,
    `Цена: <b>${ctx.session.materialsTemp.price}₽</b>/${ctx.session.materialsTemp.unit}\nОтправьте свою цену или нажмите «Оставить»:`,
    Markup.inlineKeyboard([
      [Markup.button.callback("✅ Оставить текущую цену", "keep_price")],
      backButton("back_materials"),
    ])
  );
}

async function handleMaterialPrice(ctx: BotContext, text: string) {
  ctx.session.materialsTemp.price = text.replace(/\s/g, "").replace(",", ".");
  return askMaterialShop(ctx);
}

async function askMaterialShop(ctx: BotContext) {
  const shopRows = await getShopRows();
  ctx.session._shopRows = shopRows;
  ctx.session._page = 0;
  return showShopButtons(ctx);
}

async function showShopButtons(ctx: BotContext, edit = false) {
  const shopRows = ctx.session._shopRows || [];
  const page = ctx.session._page || 0;

  const items = shopRows.map((s, i) => ({
    label: s.shop,
    callback: `ms_${i}`,
  }));

  const buttons = paginateButtons(items, page, "ms_", [
    [Markup.button.callback("Без магазина", "ms_-1")],
    backButton("back_materials"),
  ]);

  ctx.session.step = "material_shop";
  const text = "Выберите <b>магазин</b>:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function handleMaterialShop(ctx: BotContext, text: string) {
  ctx.session.materialsTemp.shop = text;
  const mt = ctx.session.materialsTemp;
  ctx.session.draft.materials.push({
    name: mt.name,
    unit: mt.unit,
    quantity: mt.quantity,
    price: mt.price,
    priceWithDiscount: mt.priceWithDiscount || mt.price,
    shop: mt.shop,
    discount: mt.discount || "",
  });
  ctx.session.materialsTemp = {};
  return askMaterialsMenu(ctx);
}

async function askSalaryMenu(ctx: BotContext) {
  const salary = ctx.session.draft.salary;
  const selected = ctx.session._selectedExecutors || [];

  let msg = "<b>Исполнители и ЗП</b>\n\n";

  if (selected.length) {
    msg += "<b>Выбранные исполнители:</b>\n";
    selected.forEach((e, i) => {
      msg += `  ${i + 1}. ${e["Сотрудник"]} (${e["Должность"]})\n`;
    });
    msg += "\n";
  }

  if (salary.length) {
    msg += "<b>Расчёт ЗП:</b>\n";
    salary.forEach((s: any, i: number) => {
      const typeLabel = s.type === "bonus" ? " 🎁 Премия" : s.type === "penalty" ? " ⚠️ Штраф" : "";
      msg += `  ${i + 1}. ${s.employee} (${s.role}) — ${s.amount}₽${typeLabel}\n`;
    });
    msg += "\n";
  }

  const salaryDelButtons: any[][] = [];
  if (salary.length) {
    salary.forEach((s: any, i: number) => {
      const typeLabel = s.type === "bonus" ? "🎁" : s.type === "penalty" ? "⚠️" : "💰";
      salaryDelButtons.push([Markup.button.callback(`🗑 ${typeLabel} Удалить №${i + 1}`, `rms_${i}`)]);
    });
  }

  const breakdown = ctx.session._salaryBreakdown;
  if (breakdown && breakdown.length) {
    msg += "<b>📊 Разбивка:</b>\n" + breakdown.join("\n") + "\n\n";
  }

  const buttons: any[][] = [];
  buttons.push([Markup.button.callback("👷 Выбрать исполнителей", "exec_select")]);
  if (selected.length > 0) {
    buttons.push([Markup.button.callback("➕ ЗП вручную", "add_salary"), Markup.button.callback("🎁 Премия", "add_bonus"), Markup.button.callback("⚠️ Штраф", "add_penalty")]);
  }
  buttons.push(...salaryDelButtons);
  if (salary.length || selected.length) {
    buttons.push([Markup.button.callback("🗑 Очистить всю ЗП", "clear_salary")]);
  }
  buttons.push([Markup.button.callback("✅ Далее →", "salary_done")]);
  if (!ctx.session._editMode && isManagerRole(ctx.session.employee)) {
    buttons.push([Markup.button.callback("💾 Сохранить сразу", "save_now")]);
  }
  buttons.push(backButton(ctx.session._editMode ? "back_summary" : "back_materials"));

  return sendAndTrack(ctx, msg, Markup.inlineKeyboard(buttons));
}

async function askSelectExecutors(ctx: BotContext) {
  const city = ctx.session.draft.city;
  let emps = await getEmployeesByCity(city);
  if (!emps.length) {
    emps = await getEmployees();
  }
  emps = emps.filter((e) => {
    const role = (e["Должность"] || "").replace(/ё/g, "е");
    if (!["Мастер", "Наемник", "Прораб"].includes(role)) return false;
    // Исключаем тех, у кого нет ТГ ID (Мастер/Прораб/Диспетчер)
    if (["Мастер", "Прораб", "Диспетчер"].includes(role)) {
      if (!(e["ТГ ID"] || "").toString().trim()) return false;
    }
    return true;
  });
  emps.sort((a, b) => (a["Сотрудник"] || "").localeCompare(b["Сотрудник"] || "", "ru"));

  ctx.session._executorList = emps;
  if (!ctx.session._selectedExecutors) ctx.session._selectedExecutors = [];
  ctx.session._page = 0;

  return showExecutorSelection(ctx);
}

async function showExecutorSelection(ctx: BotContext, edit = false) {
  const emps = ctx.session._executorList || [];
  const selected = ctx.session._selectedExecutors || [];
  const selectedNames = selected.map((s) => s["Сотрудник"]);
  const page = ctx.session._page || 0;

  let msg = "👷 <b>Выберите исполнителей</b>\n(нажмите чтобы добавить/убрать)\n\n";

  if (selected.length > 0) {
    msg += `Выбрано: ${selected.map((s) => s["Сотрудник"]).join(", ")}\n`;
  }

  const allItems = emps.map((e, i) => {
    const isSelected = selectedNames.includes(e["Сотрудник"]);
    const mark = isSelected ? "✅" : "⬜";
    return {
      label: `${mark} ${e["Сотрудник"]} (${e["Должность"]})`,
      callback: `ex_${i}`,
    };
  });

  const role = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
  const isMasterRole = role === "Мастер" || role === "Наемник";
  // У мастера/наемника меню ЗП недоступно — возвращаемся к материалам
  const backCb = isMasterRole ? "back_materials" : "back_salary";
  const buttons = paginateButtons(allItems, page, "ex_", [
    [Markup.button.callback("✅ Готово", "exec_done")],
    backButton(backCb),
  ]);

  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, msg, markup);
  return editOrSend(ctx, msg, markup);
}

async function autoCalcSalary(ctx: BotContext, opts: { showMenu?: boolean } = {}) {
  const showMenu = opts.showMenu !== false;
  const draft = ctx.session.draft;
  const city = draft.city;
  const selected = ctx.session._selectedExecutors || [];

  if (selected.length === 0) {
    return sendAndTrack(ctx, "❌ Сначала выберите исполнителей.");
  }

  const selectedMasters = selected.filter((e) => e["Должность"] === "Мастер");
  const selectedHired = selected.filter((e) => (e["Должность"] || "").replace(/ё/g, "е") === "Наемник");

  const allEmps = await getEmployeesByCity(city);
  let foremanPerson = allEmps.find((e) => e["Должность"] === "Прораб");
  if (!foremanPerson) {
    const allEmployees = await getEmployees();
    foremanPerson = allEmployees.find(
      (e) => e["Должность"] === "Прораб" && e["Город"] === city
    );
  }
  const foremanInExecutors = selected.some((e) => e["Должность"] === "Прораб");

  const salaryEntries: any[] = [];
  const workPercents = await getWorkPercents(city);

  const masterWorks = draft.works.filter((w: any) => w.executor === "Мастер");
  const breakdownLines: string[] = [];

  if (masterWorks.length > 0 && selectedMasters.length > 0) {
    let totalForemanPay = 0;
    let totalMastersPay = 0;

    for (const w of masterWorks) {
      const workSum = parseFloat(w.price || "0") * parseFloat(w.quantity || "1");
      const key = `${w.category || ""}|||${w.name || ""}`;
      const pctFromSheet = workPercents[key];
      const workPctRaw = pctFromSheet != null ? pctFromSheet : 40;
      const workPct = workPctRaw / 100;
      breakdownLines.push(`• ${w.name}: ${fmt(workSum)}₽ × ${workPctRaw}% = ${fmt(workSum * workPct)}₽`);

      if (foremanPerson && !foremanInExecutors) {
        totalForemanPay += workSum * 0.1;
        totalMastersPay += workSum * workPct - workSum * 0.1;
      } else {
        totalMastersPay += workSum * workPct;
      }
    }
    if (foremanPerson && !foremanInExecutors) {
      breakdownLines.push(`Прораб (вне): 10% от каждой = ${fmt(totalForemanPay)}₽`);
    }
    const _div = selectedMasters.length + (foremanInExecutors && foremanPerson ? 1 : 0);
    breakdownLines.push(`К делёжке мастерам: ${fmt(totalMastersPay)}₽ ÷ ${_div} = ${fmt(totalMastersPay / _div)}₽`);

    const foremanAmt = Math.max(0, round2(totalForemanPay));
    if (foremanPerson && !foremanInExecutors && foremanAmt > 0) {
      salaryEntries.push({
        employee: foremanPerson["Сотрудник"],
        role: "Прораб",
        amount: String(foremanAmt),
        isExecutor: "FALSE",
        type: "salary",
      });
    }

    const divisor = selectedMasters.length + (foremanInExecutors && foremanPerson ? 1 : 0);
    const masterShare = Math.max(0, round2(totalMastersPay / divisor));

    for (const m of selectedMasters) {
      salaryEntries.push({
        employee: m["Сотрудник"],
        role: "Мастер",
        amount: String(masterShare),
        isExecutor: "",
        type: "salary",
      });
    }

    if (foremanInExecutors && foremanPerson) {
      salaryEntries.push({
        employee: foremanPerson["Сотрудник"],
        role: "Прораб",
        amount: String(masterShare),
        // Прораб выбран среди исполнителей — помечаем явно
        isExecutor: "TRUE",
        type: "salary",
      });
    }
  }

  const hiredWorks = draft.works.filter((w: any) => (w.executor || "").replace(/ё/g, "е") === "Наемник");

  if (hiredWorks.length > 0 && selectedHired.length > 0) {
    for (const hw of selectedHired) {
      const hiredPct = await getHiredPercent(hw["Сотрудник"]);
      if (hiredPct <= 0) continue;
      const pctFraction = hiredPct / 100;
      let total = 0;
      for (const w of hiredWorks) {
        total += parseFloat(w.price || "0") * parseFloat(w.quantity || "1");
      }
      const amount = round2(total * pctFraction);
      if (amount > 0) {
        salaryEntries.push({
          employee: hw["Сотрудник"],
          role: "Наемник",
          amount: String(amount),
          isExecutor: "",
          type: "salary",
        });
      }
    }
  }

  const existing = ctx.session.draft.salary || [];
  const preservedEntries = existing.filter((s: any) => {
    if (s.type === "bonus" || s.type === "penalty") return true;
    if (s.type === "salary" && s.manual === true) return true;
    return false;
  });
  const manualSalaryNames = new Set(
    preservedEntries
      .filter((s: any) => s.type === "salary" && s.manual === true)
      .map((s: any) => s.employee),
  );
  const finalAuto = salaryEntries.filter((s: any) => {
    if (s.type !== "salary") return true;
    return !manualSalaryNames.has(s.employee);
  });
  // Гарантируем, что все выбранные исполнители попадут в salary, даже если
  // авто-расчёт дал им 0 (нет работ их роли, % наёмника не задан и т.д.).
  // Иначе они "потеряются" в JSON заявки.
  const accountedNames = new Set<string>([
    ...finalAuto.map((s: any) => s.employee),
    ...manualSalaryNames,
  ]);
  for (const e of selected) {
    const name = e["Сотрудник"];
    if (!name || accountedNames.has(name)) continue;
    finalAuto.push({
      employee: name,
      role: e["Должность"] || "",
      amount: "0",
      isExecutor: "",
      type: "salary",
    });
    accountedNames.add(name);
  }
  ctx.session.draft.salary = [...finalAuto, ...preservedEntries];
  ctx.session._salaryBreakdown = breakdownLines;
  if (!showMenu) return;
  return askSalaryMenu(ctx);
}

async function getSelectedForManual(ctx: BotContext) {
  const selected = [...(ctx.session._selectedExecutors || [])];
  const city = ctx.session.draft?.city;
  if (city) {
    try {
      const emps = await getEmployeesByCity(city);
      const foreman = emps.find((e) => e["Должность"] === "Прораб");
      if (foreman && !selected.some((s) => s["Сотрудник"] === foreman["Сотрудник"])) {
        selected.push(foreman);
      }
    } catch {}
  }
  ctx.session._empList = selected;
  return selected;
}

async function askSalaryEmployee(ctx: BotContext) {
  const emps = await getSelectedForManual(ctx);
  const buttons = emps.map((e, i) => [
    Markup.button.callback(
      `${e["Сотрудник"]} (${e["Должность"]})`.slice(0, 60),
      `se_${i}`
    ),
  ]);
  buttons.push(backButton("back_salary"));
  return sendAndTrack(ctx, "Выберите сотрудника для <b>ЗП</b>:", Markup.inlineKeyboard(buttons));
}

async function askBonusEmployee(ctx: BotContext) {
  const emps = await getSelectedForManual(ctx);
  const buttons = emps.map((e, i) => [
    Markup.button.callback(
      `${e["Сотрудник"]} (${e["Должность"]})`.slice(0, 60),
      `be_${i}`
    ),
  ]);
  buttons.push(backButton("back_salary"));
  return sendAndTrack(ctx, "Выберите сотрудника для <b>премии</b> 🎁:", Markup.inlineKeyboard(buttons));
}

async function askPenaltyEmployee(ctx: BotContext) {
  const emps = await getSelectedForManual(ctx);
  const buttons = emps.map((e, i) => [
    Markup.button.callback(
      `${e["Сотрудник"]} (${e["Должность"]})`.slice(0, 60),
      `pe_${i}`
    ),
  ]);
  buttons.push(backButton("back_salary"));
  return sendAndTrack(ctx, "Выберите сотрудника для <b>штрафа</b> ⚠️:", Markup.inlineKeyboard(buttons));
}

async function handleSalaryEmployee(ctx: BotContext, text: string) {
  const idx = parseInt(text, 10) - 1;
  const emps = ctx.session._empList;
  if (!emps || idx < 0 || idx >= emps.length) {
    return sendAndTrack(ctx, "Некорректный номер. Попробуйте ещё раз:");
  }
  ctx.session.salaryTemp = {
    employee: emps[idx]["Сотрудник"],
    role: emps[idx]["Должность"],
  };
  ctx.session.step = "salary_amount";
  return sendAndTrack(ctx, `Введите сумму ЗП для ${emps[idx]["Сотрудник"]}:`,
    Markup.inlineKeyboard([backButton("back_salary")]));
}

async function handleSalaryAmount(ctx: BotContext, text: string) {
  const st = ctx.session.salaryTemp;
  const salary = ctx.session.draft.salary;
  const amount = text.replace(/\s/g, "");
  const existingIdx = salary.findIndex(
    (s: any) => s.employee === st.employee && s.type === "salary"
  );
  const entry = {
    employee: st.employee,
    role: st.role,
    amount,
    isExecutor: "",
    type: "salary",
    manual: true,
  };
  if (existingIdx >= 0) {
    salary[existingIdx] = entry;
  } else {
    salary.push(entry);
  }
  ctx.session.salaryTemp = {};
  return askSalaryMenu(ctx);
}

async function handleBonusAmount(ctx: BotContext, text: string) {
  const st = ctx.session.salaryTemp;
  ctx.session.draft.salary.push({
    employee: st.employee,
    role: st.role,
    amount: text.replace(/\s/g, ""),
    isExecutor: "",
    type: "bonus",
  });
  ctx.session.salaryTemp = {};
  return askSalaryMenu(ctx);
}

async function handlePenaltyAmount(ctx: BotContext, text: string) {
  const st = ctx.session.salaryTemp;
  ctx.session.draft.salary.push({
    employee: st.employee,
    role: st.role,
    amount: text.replace(/\s/g, ""),
    isExecutor: "",
    type: "penalty",
  });
  ctx.session.salaryTemp = {};
  return askSalaryMenu(ctx);
}

async function askTransport(ctx: BotContext) {
  const transports = await getTransportRows();
  ctx.session._transportList = transports;
  ctx.session._page = 0;
  return showTransportButtons(ctx);
}

async function showTransportButtons(ctx: BotContext, edit = false) {
  const transports = ctx.session._transportList || [];
  const page = ctx.session._page || 0;

  const items = transports.map((t, i) => ({
    label: t.transport,
    callback: `tr_${i}`,
  }));

  const extraRows: any[][] = [
    [Markup.button.callback("💰 Своя сумма", "tr_custom"), Markup.button.callback("Без транспорта", "tr_-1")],
  ];
  if (!ctx.session._editMode && isManagerRole(ctx.session.employee)) {
    extraRows.push([Markup.button.callback("💾 Сохранить сразу", "save_now")]);
  }
  extraRows.push(backButton(ctx.session._editMode ? "back_summary" : "back_comment"));
  const buttons = paginateButtons(items, page, "tr_", extraRows);

  const text = "Шаг 8/10: Выберите <b>транспорт</b>:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, text, markup);
  return sendAndTrack(ctx, text, markup);
}

async function handleMileage(ctx: BotContext, text: string) {
  ctx.session.draft.mileage = text;
  const trList = ctx.session._transportList || [];
  const trName = ctx.session.draft.transport;
  const trRow = trList.find((t) => t.transport === trName);

  const km = parseFloat(text) || 0;
  const fix = parseFloat((trRow?.fix || "0").replace(/\s/g, "").replace(",", "."));
  const rate = parseFloat((trRow?.rate || "0").replace(/\s/g, "").replace(",", "."));
  const tripCost = fix + km * rate;
  ctx.session.draft.tripCost = String(tripCost);

  if (ctx.session._editMode) { ctx.session._editMode = false; return showSummary(ctx); }
  return askWorksMenu(ctx);
}

async function askOpsMenu(ctx: BotContext) {
  const d = ctx.session.draft;
  const ops = d.operations;
  // Считаем итог заявки (работы + материалы + выезд + наценка)
  const totalWorks = d.works.reduce(
    (s: number, w: any) => s + parseFloat(w.price || "0") * parseFloat(w.quantity || "1"),
    0,
  );
  const totalMat = d.materials.reduce(
    (s: number, m: any) => s + parseFloat(m.price || m.priceWithDiscount || "0") * parseFloat(m.quantity || "1"),
    0,
  );
  const tripCost = parseFloat(d.tripCost || "0") || 0;
  const surchargePct = parseFloat(d.surchargePercent || "0") || 0;
  const baseTotal = totalWorks + totalMat + tripCost;
  const grandTotal = baseTotal * (1 + surchargePct / 100);
  const totalPaid = ops.reduce((s: number, o: any) => s + parseFloat(o.amount || "0"), 0);
  const remaining = grandTotal - totalPaid;
  const fmtN = (n: number) => normalizeNumber(String(Math.round(n))) || "0";

  let msg = `<b>Оплаты</b>\n\n`;
  msg += `💰 Итого по заявке: <b>${fmtN(grandTotal)}₽</b>\n`;
  msg += `✅ Оплачено: <b>${fmtN(totalPaid)}₽</b>\n`;
  msg += `🧾 Остаток: <b>${fmtN(remaining)}₽</b>\n\n`;
  if (ops.length) {
    ops.forEach((o: any, i: number) => {
      msg += `${i + 1}. ${o.amount}₽ — ${o.account} (${o.date})\n`;
    });
    msg += "\n";
  }

  const buttons: any[][] = [
    [Markup.button.callback("➕ Добавить оплату", "add_op")],
  ];
  if (ops.length) {
    ops.forEach((_: any, i: number) => {
      buttons.push([Markup.button.callback(`🗑 Удалить №${i + 1}`, `rmo_${i}`)]);
    });
    buttons.push([Markup.button.callback("🗑 Очистить все оплаты", "clear_ops")]);
  }
  buttons.push([Markup.button.callback("✅ Завершить →", "ops_done")]);
  const opsBack = ctx.session._editMode
    ? "back_summary"
    : ctx.session._finishMode
      ? "exec_select"
      : "back_salary";
  buttons.push(backButton(opsBack));

  return sendAndTrack(ctx, msg, Markup.inlineKeyboard(buttons));
}

async function askOpAmount(ctx: BotContext) {
  ctx.session.step = "op_amount";
  return sendAndTrack(ctx, "Введите <b>сумму оплаты</b>:",
    Markup.inlineKeyboard([backButton("back_ops")]));
}

async function handleOpAmount(ctx: BotContext, text: string) {
  ctx.session.opsTemp.amount = text.replace(/\s/g, "");
  const lists = await getLists();
  const accounts = (lists["Счета"] || []).slice().sort((a, b) => a.localeCompare(b, "ru"));
  ctx.session._accountList = accounts;
  ctx.session._page = 0;
  return showAccountButtons(ctx);
}

async function showAccountButtons(ctx: BotContext, edit = false) {
  const accounts = ctx.session._accountList || [];
  const page = ctx.session._page || 0;

  const items = accounts.map((a, i) => ({
    label: a,
    callback: `oa_${i}`,
  }));

  const buttons = paginateButtons(items, page, "oa_", [
    backButton("back_ops"),
  ]);

  ctx.session.step = "op_account";
  const textMsg = "Выберите <b>счёт</b>:";
  const markup = Markup.inlineKeyboard(buttons);
  if (edit) return editOrSend(ctx, textMsg, markup);
  return sendAndTrack(ctx, textMsg, markup);
}

async function askOpDate(ctx: BotContext, year?: number, month?: number) {
  const now = new Date();
  const y = year ?? now.getFullYear();
  const m = month ?? now.getMonth();
  ctx.session.step = "op_date";
  const todayStr = `${String(now.getDate()).padStart(2, "0")}.${String(now.getMonth() + 1).padStart(2, "0")}.${now.getFullYear()}`;
  const calRows = buildCalendar(y, m, "opc").reply_markup.inline_keyboard;
  return sendAndTrack(
    ctx,
    "Выберите <b>дату оплаты</b>:",
    Markup.inlineKeyboard([
      [Markup.button.callback(`📅 Сегодня (${todayStr})`, "opd_today")],
      [Markup.button.callback("📅 Дата заявки", "opd_order")],
      ...calRows,
      backButton("back_ops"),
    ])
  );
}

async function handleOpAccount(ctx: BotContext, text: string) {
  ctx.session.opsTemp.account = text;
  return askOpDate(ctx);
}

function finalizeOp(ctx: BotContext, date: string) {
  const ot = ctx.session.opsTemp;
  ctx.session.draft.operations.push({
    date,
    amount: ot.amount,
    account: ot.account,
    article: "Оплата от клиента",
  });
  ctx.session.opsTemp = {};
  return askOpsMenu(ctx);
}

async function showSummary(ctx: BotContext) {
  ctx.session._editMode = false;
  const d = ctx.session.draft;
  const totalWorks = d.works.reduce(
    (s: number, w: any) =>
      s + parseFloat(w.price || "0") * parseFloat(w.quantity || "1"),
    0
  );
  const totalMat = d.materials.reduce(
    (s: number, m: any) =>
      s + parseFloat(m.price || m.priceWithDiscount || "0") * parseFloat(m.quantity || "1"),
    0
  );
  const salaryItems = d.salary.filter((s: any) => s.type !== "penalty");
  const penaltyItems = d.salary.filter((s: any) => s.type === "penalty");
  const totalSalary = salaryItems.reduce(
    (s: number, sl: any) => s + parseFloat(sl.amount || "0"),
    0
  );
  const totalPenalty = penaltyItems.reduce(
    (s: number, sl: any) => s + parseFloat(sl.amount || "0"),
    0
  );
  const totalOps = d.operations.reduce(
    (s: number, o: any) => s + parseFloat(o.amount || "0"),
    0
  );

  const fmt = (n: any) => normalizeNumber(n) || "0";
  let msg = `📋 <b>Итог заявки</b>\n\n`;
  msg += `📞 Телефон: ${d.phone}\n`;
  msg += `👤 Клиент: ${d.clientName}\n`;
  msg += `📍 Адрес: ${d.address}${d.city ? `, ${d.city}` : ""}\n`;
  msg += `👷 Ответственный: ${d.responsible}\n`;
  msg += `📅 Дата: ${d.date} ${d.time}\n`;
  msg += `💬 Комментарий: ${d.comment || "—"}\n`;
  if (d.transport) {
    msg += `🚗 Транспорт: ${d.transport} (${fmt(d.mileage) || "—"}км, выезд ${fmt(d.tripCost) || "—"}₽)\n\n`;
  } else {
    msg += `🚗 Транспорт: —\n\n`;
  }

  if (d.works.length) {
    msg += `<b>Работы (${fmt(totalWorks)}₽):</b>\n`;
    d.works.forEach((w: any) => {
      msg += `  • ${w.name} — ${fmt(w.quantity)}×${fmt(w.price)}₽ (${w.executor})\n`;
    });
    msg += "\n";
  }

  const roleNow = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
  const isManagerNow = roleNow === "Руководитель";

  if (d.materials.length) {
    msg += `<b>Материалы (${fmt(totalMat)}₽):</b>\n`;
    d.materials.forEach((m: any) => {
      // Цена для клиента (продажная) — одна и та же для всех ролей.
      // Руководителю дополнительно показываем себестоимость и скидку магазина.
      const price = m.price || m.priceWithDiscount;
      const cost = m.priceWithDiscount;
      const costLabel = isManagerNow && cost && cost !== price ? ` (себес ${fmt(cost)}₽)` : "";
      const discountLabel = isManagerNow && m.discount ? ` (скидка ${m.discount})` : "";
      const shopLabel = m.shop ? ` [${m.shop}]` : "";
      msg += `  • ${m.name} — ${fmt(m.quantity)}×${fmt(price)}₽${costLabel}${discountLabel}${shopLabel}\n`;
    });
    msg += "\n";
  }

  if (d.salary.length && isManagerNow) {
    const netSalary = totalSalary - totalPenalty;
    msg += `<b>ЗП (${fmt(netSalary)}₽):</b>\n`;
    salaryItems.forEach((s: any) => {
      const label = s.type === "bonus" ? " 🎁" : "";
      msg += `  • ${s.employee} (${s.role}) — ${fmt(s.amount)}₽${label}\n`;
    });
    if (penaltyItems.length) {
      msg += `<b>Штрафы (-${fmt(totalPenalty)}₽):</b>\n`;
      penaltyItems.forEach((s: any) => {
        msg += `  • ${s.employee} (${s.role}) — -${fmt(s.amount)}₽ ⚠️\n`;
      });
    }
    msg += "\n";
  } else if ((ctx.session._selectedExecutors?.length || 0) > 0) {
    const execs = ctx.session._selectedExecutors || [];
    msg += `<b>Исполнители:</b>\n`;
    execs.forEach((e: any) => {
      msg += `  • ${e["Сотрудник"]} (${e["Должность"]})\n`;
    });
    msg += "\n";
  }

  if (d.operations.length) {
    msg += `<b>Оплаты (${totalOps}₽):</b>\n`;
    d.operations.forEach((o: any) => {
      msg += `  • ${o.amount}₽ → ${o.account}\n`;
    });
    msg += "\n";
  }

  const surchargePct = parseFloat(d.surchargePercent || "0") || 0;
  const baseTotal = totalWorks + totalMat + parseFloat(d.tripCost || "0");
  const markupDelta = baseTotal * (surchargePct / 100);
  const grandTotal = baseTotal + markupDelta;
  if (surchargePct > 0) {
    msg += `📈 Наценка: <b>${d.surchargePercent}%</b> (+${fmt(markupDelta)}₽)\n`;
  }
  msg += `<b>ИТОГО: ${fmt(grandTotal)}₽</b>`;

  const finish = ctx.session._finishMode;
  const role = (ctx.session.employee?.["Должность"] || "").trim().replace(/ё/g, "е");
  const isMaster = role === "Мастер" || role === "Наемник";
  const isProrab = role === "Прораб";
  const isDispatcher = role === "Диспетчер";
  const isManager = role === "Руководитель";
  const editButtons: any[][] = [];
  if (!finish && !isMaster) {
    editButtons.push(
      [Markup.button.callback("📞 Телефон", "edit_phone"), Markup.button.callback("📍 Адрес", "edit_address")],
      [Markup.button.callback("🏙 Город", "edit_city"), Markup.button.callback("👷 Ответств.", "edit_responsible")],
      [Markup.button.callback("📅 Дата", "edit_date"), Markup.button.callback("🕐 Время", "edit_time")],
    );
  }
  editButtons.push(
    [Markup.button.callback("💬 Коммент.", "edit_comment"), Markup.button.callback("🔧 Работы", "edit_works")],
  );
  if (isManager) {
    editButtons.push(
      [Markup.button.callback("📦 Материалы", "edit_materials"), Markup.button.callback("👷 Исполнители", "edit_salary")],
    );
  } else if (isDispatcher) {
    editButtons.push(
      [Markup.button.callback("📦 Материалы (склад)", "edit_materials")],
    );
  } else {
    editButtons.push(
      [Markup.button.callback("📦 Материалы", "edit_materials"), Markup.button.callback("👷 Исполнители", "finish_pick_executors")],
    );
  }
  if (isDispatcher) {
    editButtons.push([Markup.button.callback("🚗 Транспорт", "edit_transport")]);
  } else {
    editButtons.push([Markup.button.callback("🚗 Транспорт", "edit_transport"), Markup.button.callback("💵 Оплаты", "edit_ops")]);
  }
  if (isManager) {
    const curMarkup = d.surchargePercent ? `${d.surchargePercent}%` : "не задано";
    editButtons.push([Markup.button.callback(`📈 Наценка %: ${curMarkup}`, "edit_markup")]);
  }
  editButtons.push(
    ctx.session._editingOrderNum
      ? [Markup.button.callback(`💾 Сохранить изменения (№${ctx.session._editingOrderNum})`, "save_edit")]
      : [Markup.button.callback("✅ Создать заявку", "confirm_order")],
  );
  if (isManager && !ctx.session._editingOrderNum && !finish) {
    editButtons.push(
      [Markup.button.callback("🚫 Закрыть: Отказ", "confirm_order_refusal")],
      [Markup.button.callback("✓ Закрыть: Сделано 97%", "confirm_order_done97")],
    );
  }
  editButtons.push([Markup.button.callback("❌ Отменить", "cancel_order")]);

  return sendAndTrack(ctx, msg, Markup.inlineKeyboard(editButtons));
}

async function handleConfirmOrder(ctx: BotContext, status: string = "Новая") {
  const d = ctx.session.draft;
  const emp = ctx.session.employee;
  const isClosed = status !== "Новая";

  await ctx.reply(isClosed ? `⏳ Создаю и закрываю заявку (${status})...` : "⏳ Создаю заявку...");

  try {
    const result = await createOrder(
      {
        ...d,
        createdBy: emp?.["Сотрудник"] || "Бот",
        createdByRole: emp?.["Должность"] || "",
      },
      status,
    );

    const orderNumStr = (result.orderNum || "").toString().trim();
    // Для закрытых сразу при создании — помечаем как "уведомлено", чтобы поллер не дёргал.
    // Для НОВЫХ — НЕ помечаем и НЕ отправляем уведомление здесь: пусть поллер сам
    // подхватит запись из таблицы и разошлёт (так избегаем дублей).
    if (isClosed) {
      seenOrderNums.add(orderNumStr);
    }

    ctx.session.step = undefined;
    const headLine = isClosed
      ? `✅ <b>Заявка №${result.orderNum} создана и закрыта (${status})</b>\n\n`
      : `✅ <b>Заявка №${result.orderNum} создана!</b>\n\n`;
    return ctx.reply(
      headLine +
        `📍 ${d.address}${d.city ? `, ${d.city}` : ""}\n` +
        `📞 ${d.phone}\n` +
        `📅 ${d.date} ${d.time || ""}` +
        (d.comment ? `\n💬 ${d.comment}` : ""),
      {
        parse_mode: "HTML",
        ...mainMenuMarkup(emp),
      }
    );
  } catch (err: any) {
    console.error("Order creation error:", err);
    return ctx.reply(`❌ Ошибка создания: ${err.message}`, mainMenuMarkup(emp));
  }
}

async function handleSaveEdit(ctx: BotContext) {
  const d = ctx.session.draft;
  const emp = ctx.session.employee;
  const num = ctx.session._editingOrderNum;
  if (!num) return ctx.reply("❌ Нет активного режима редактирования.");

  await ctx.reply(`⏳ Сохраняю изменения заявки №${num}...`);

  try {
    const wasFinish = !!ctx.session._finishMode;
    // "Создал заявку" не меняем — берём из загруженного draft (исходный создатель).
    // Если по какой-то причине пусто — фолбэк на текущего сотрудника.
    const result = await updateOrder(num, {
      ...d,
      createdBy: (d as any).createdBy || emp?.["Сотрудник"] || "Бот",
      createdByRole: emp?.["Должность"] || "",
      // Ответственный в строках листа "Операции" = тот, кто сейчас заполняет отчёт
      filledBy: emp?.["Сотрудник"] || "",
    } as any, ctx.session._editingStatus || "Новая");

    if (wasFinish) {
      try {
        await updateOrderField(num, "Дата закрытия 97%", nowDateTime());
      } catch (e: any) {
        console.error("set Дата закрытия 97% error:", e?.message || e);
      }
    }

    await setOrderEditingFlag(num, false);
    ctx.session.step = undefined;
    ctx.session._editingOrderNum = undefined;
    ctx.session._editingStatus = undefined;
    const wasFinishLocal = wasFinish;
    ctx.session._finishMode = false;
    return ctx.reply(
      `✅ <b>Заявка №${result.orderNum} ${wasFinishLocal ? "сохранена" : "обновлена"}!</b>\n\n` +
        `📍 ${d.address}${d.city ? `, ${d.city}` : ""}\n` +
        `📞 ${d.phone}\n` +
        `📅 ${d.date} ${d.time || ""}` +
        (d.comment ? `\n💬 ${d.comment}` : ""),
      {
        parse_mode: "HTML",
        ...mainMenuMarkup(emp),
      },
    );
  } catch (err: any) {
    console.error("Order update error:", err);
    await setOrderEditingFlag(num, false);
    return ctx.reply(`❌ Ошибка сохранения: ${err.message}`, mainMenuMarkup(emp));
  }
}


bot.command("orders", async (ctx) => {
  ensureSession(ctx);
  const tgId = String(ctx.from.id);
  if (!ctx.session.employee) {
    const emp = await getEmployeeByTgId(tgId);
    if (!emp)
      return ctx.reply("⛔ Вы не зарегистрированы. Используйте /start");
    ctx.session.employee = emp;
  }

  const orders = await getOrders(15);
  if (!orders.length) return ctx.reply("Заявок пока нет.");

  let msg = "📋 <b>Последние заявки:</b>\n\n";
  for (const o of orders) {
    if (!o["№ заявки"]) continue;
    msg += `<b>№${o["№ заявки"]}</b> | ${o["Статус"]} | ${o["Клиент"]} | ${normalizeDateField(o["Дата заявки"] || "")}\n`;
    msg += `  📍 ${o["Адрес"]} | 💰 ${normalizeNumber(o["Общий итог"]) || "—"}₽\n\n`;
  }

  return ctx.reply(msg, {
    parse_mode: "HTML",
    ...mainMenuMarkup(ctx.session.employee),
  });
});

async function handleViewOrder(ctx: BotContext, num: string) {
  ensureSession(ctx);
  const order = await getOrderByNumber(num);
  if (!order) return ctx.reply(`Заявка №${num} не найдена.`);

  const num2 = (v: any) => normalizeNumber(v) || "0";
  let msg = `📋 <b>Заявка №${order["№ заявки"]}</b>\n\n`;
  msg += `Статус: <b>${order["Статус"]}</b>\n`;
  msg += `📞 ${order["Телефон"]} — ${order["Клиент"]}\n`;
  msg += `📍 ${order["Адрес"]}, ${order["Город"]}\n`;
  msg += `👷 ${order["Ответственный"]}\n`;
  msg += `📅 ${normalizeDateField(order["Дата заявки"] || "")} | Исп: ${normalizeDateField(order["Дата исполнения"] || "")} ${order["Время исполнения"] || ""}\n`;
  msg += `💬 ${order["Комментарий"] || "—"}\n\n`;
  msg += `💰 Работы: ${num2(order["Сумма работ Факт"])}₽\n`;
  msg += `📦 Материалы: ${num2(order["Сумма материалов со скидкой"])}₽\n`;
  msg += `🚗 Выезд: ${num2(order["Выезд сумма"])}₽\n`;
  msg += `<b>ИТОГО: ${num2(order["Общий итог"])}₽</b>\n`;
  msg += `💵 Оплачено: ${num2(order["Оплачено"])}₽\n`;
  msg += `📊 Остаток: ${num2(order["Остаток"])}₽\n`;
  msg += `👨‍💼 ЗП: ${num2(order["Итог ЗП (без наемников)"])}₽\n`;
  msg += `📈 Маржа: ${num2(order["Маржа по заявке"])}₽ (${order["Марж-сть"] || "—"})`;

  return ctx.reply(msg, {
    parse_mode: "HTML",
    ...mainMenuMarkup(ctx.session.employee),
  });
}

bot.command("help", async (ctx) => {
  ensureSession(ctx);
  return ctx.reply(
    `📖 <b>Справка:</b>\n\n` +
      `• Создать заявку — оформление нового заказа\n` +
      `• Последние заявки — список 15 последних\n` +
      `• Найти заявку — поиск по номеру\n\n` +
      `Нажмите /start для главного меню.`,
    { parse_mode: "HTML" }
  );
});

bot.command("cancel", async (ctx) => {
  ensureSession(ctx);
  ctx.session.step = undefined;
  ctx.session.draft = undefined;
  ctx.session._editingOrderNum = undefined;
  ctx.session._editingStatus = undefined;
  return showMainMenu(ctx, "❌ Действие отменено.");
});

function nowDateTime(): string {
  const d = new Date();
  const tz = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${pad(tz.getUTCDate())}.${pad(tz.getUTCMonth() + 1)}.${tz.getUTCFullYear()} ${pad(tz.getUTCHours())}:${pad(tz.getUTCMinutes())}`;
}

async function notifyResponsible(orderNum: string, responsibleName: string, summary: string) {
  if (!responsibleName) return;
  try {
    const emp = await getEmployeeByName(responsibleName);
    const tgId = (emp?.["ТГ ID"] || "").trim();
    if (!tgId) {
      console.log(`notifyResponsible: нет ТГ ID для "${responsibleName}"`);
      return;
    }
    const role = (emp?.["Должность"] || "").trim().replace(/ё/g, "е");
    const isProrab = role === "Прораб";
    const buttons = [
      [Markup.button.callback("▶️ Взять в работу", `take_${orderNum}`)],
      ...(isProrab ? [[Markup.button.callback("🔁 Переназначить", `reass_${orderNum}`)]] : []),
      [Markup.button.callback("🏠 Меню", "menu_home")],
    ];
    await bot.telegram.sendMessage(
      tgId,
      `📩 <b>Новая заявка №${orderNum}</b>\n\n${summary}`,
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard(buttons),
      }
    );
  } catch (e: any) {
    console.error("notifyResponsible error:", e?.message || e);
  }
}

bot.catch((err: any) => {
  console.error("Bot error:", err);
});

const seenOrderNums = new Set<string>();
const seenClosed97 = new Set<string>();
const seenClosed100 = new Set<string>();
let pollerStarted = false;

async function notifyCityManagersAboutClosure(
  orderNum: string,
  city: string,
  percent: 97 | 100,
  o: Record<string, string>,
) {
  try {
    const employees = await getEmployees();
    const cityNorm = (city || "").trim().toLowerCase();
    const managers = employees.filter((e) => {
      const role = (e["Должность"] || "").trim().replace(/ё/g, "е");
      if (role !== "Руководитель") return false;
      const empCity = (e["Город"] || "").trim().toLowerCase();
      return cityNorm ? empCity === cityNorm : true;
    });
    if (!managers.length) {
      console.log(`notifyCityManagersAboutClosure: нет руководителя по городу "${city}" для №${orderNum}`);
      return;
    }
    const date = normalizeDateField(o["Дата исполнения"] || "");
    const time = (o["Время исполнения"] || "").toString().trim();
    const closedAt = (o[`Дата закрытия ${percent}%`] || "").toString().trim();
    let msg = `🏁 <b>Заявка №${orderNum} закрыта (${percent}%)</b>\n\n`;
    msg += `📍 ${o["Адрес"] || "—"}, ${o["Город"] || ""}\n`;
    msg += `📞 ${o["Телефон"] || "—"} — ${o["Клиент"] || ""}\n`;
    msg += `📅 ${date || "—"} ${time}`.trim() + "\n";
    msg += `👷 Ответственный: ${o["Ответственный"] || "—"}\n`;
    if (closedAt) msg += `🕐 Закрыта: ${closedAt}\n`;
    const sumOrder = (o["Сумма заявки"] || o["Сумма"] || "").toString().trim();
    const ostatok = (o["Остаток"] || "").toString().trim();
    if (sumOrder) msg += `💰 Сумма: ${sumOrder}₽\n`;
    if (ostatok) msg += `🧾 Остаток: ${ostatok}₽\n`;
    for (const m of managers) {
      const tgId = (m["ТГ ID"] || "").trim();
      if (!tgId) continue;
      try {
        await bot.telegram.sendMessage(tgId, msg, { parse_mode: "HTML" });
      } catch (e: any) {
        console.error(`notifyCityManagersAboutClosure send error (${m["Сотрудник"]}):`, e?.message || e);
      }
    }
  } catch (e: any) {
    console.error("notifyCityManagersAboutClosure error:", e?.message || e);
  }
}

async function pollOrderClosures() {
  try {
    const orders = await getAllOrders();
    for (const o of orders) {
      const num = (o["№ заявки"] || "").toString().trim();
      if (!num) continue;
      const closed97 = (o["Дата закрытия 97%"] || "").toString().trim();
      const closed100 = (o["Дата закрытия 100%"] || "").toString().trim();
      const city = (o["Город"] || "").toString().trim();
      if (closed97 && !seenClosed97.has(num)) {
        seenClosed97.add(num);
        await notifyCityManagersAboutClosure(num, city, 97, o);
      }
      if (closed100 && !seenClosed100.has(num)) {
        seenClosed100.add(num);
        await notifyCityManagersAboutClosure(num, city, 100, o);
      }
    }
  } catch (e: any) {
    console.error("pollOrderClosures error:", e?.message || e);
  }
}

function buildSheetOrderSummary(o: Record<string, string>): string {
  const date = normalizeDateField(o["Дата исполнения"] || "");
  const time = (o["Время исполнения"] || "").toString().trim();
  const lines = [
    `📍 ${o["Адрес"] || "—"}, ${o["Город"] || ""}`,
    `📞 ${o["Телефон"] || "—"} — ${o["Клиент"] || ""}`,
    `📅 ${date || "—"} ${time}`.trim(),
  ];
  if ((o["Комментарий"] || "").trim()) lines.push(`💬 ${o["Комментарий"]}`);
  return lines.join("\n");
}

async function notifyManagersAboutSheetOrder(
  orderNum: string,
  summary: string,
  excludeNames: string[],
) {
  try {
    const employees = await getEmployees();
    const managers = employees.filter((e) => {
      const role = (e["Должность"] || "").trim().replace(/ё/g, "е");
      return role === "Руководитель";
    });
    const excludeSet = new Set(
      excludeNames.map((n) => (n || "").trim()).filter(Boolean),
    );
    for (const m of managers) {
      const empName = (m["Сотрудник"] || "").trim();
      if (empName && excludeSet.has(empName)) continue;
      const tgId = (m["ТГ ID"] || "").trim();
      if (!tgId) continue;
      try {
        await bot.telegram.sendMessage(
          tgId,
          `📩 <b>Новая заявка №${orderNum}</b> (через таблицу)\n\n${summary}`,
          { parse_mode: "HTML" },
        );
      } catch (e: any) {
        console.error(`notifyManager error (${empName}):`, e?.message || e);
      }
    }
  } catch (e: any) {
    console.error("notifyManagersAboutSheetOrder error:", e?.message || e);
  }
}

// Anti-duplicate: время последнего успешного уведомления по № заявки в этом
// процессе. Нужно из-за read-after-write задержки Google Sheets — иначе в
// течение ~минуты после markOrderNotified ячейка "Уведомлено" может ещё
// читаться как пустая. Cooldown короткий, чтобы при ручной очистке "да"
// поллер мог пере-уведомить ответственного через ~1-2 минуты.
const recentlyNotifiedAt = new Map<string, number>();
const RENOTIFY_COOLDOWN_MS = 90_000;
let pollInFlight = false;

async function pollNewSheetOrders() {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const orders = await getAllOrders();
    const nowTs = Date.now();
    for (const o of orders) {
      const num = (o["№ заявки"] || "").toString().trim();
      if (!num) continue;

      const notified = (o["Уведомлено"] || "").toString().trim();
      if (notified) {
        seenOrderNums.add(num);
        // Если ячейка снова стала пустой в будущем — мы должны пере-уведомить,
        // поэтому не блокируем по cooldown навсегда. Просто фиксируем как
        // "видели как уведомлённую" — старая запись в recentlyNotifiedAt больше
        // не нужна, удаляем, чтобы не мешала повторному уведомлению.
        recentlyNotifiedAt.delete(num);
        continue;
      }
      // Защита от дубликата из-за устаревшего чтения сразу после нашего
      // markOrderNotified. Когда оператор сотрёт "да" вручную и пройдёт
      // cooldown — поллер пере-уведомит ответственного.
      const last = recentlyNotifiedAt.get(num);
      if (last && nowTs - last < RENOTIFY_COOLDOWN_MS) continue;

      const status = (o["Статус"] || "").trim();
      // Уведомляем для статусов "Новая" и "В работе"; остальные пропускаем
      if (status !== "Новая" && status !== "В работе") {
        // Столбец "Уведомлено" не трогаем для остальных статусов
        continue;
      }

      const responsible = (o["Ответственный"] || "").trim();
      const creator = (o["Создал заявку"] || "").trim();
      const summary = buildSheetOrderSummary(o);
      console.log(`📥 Новая заявка из таблицы: №${num}, отв.: "${responsible}", создал: "${creator}"`);

      // ВАЖНО: помечаем заявку как обработанную ДО отправки уведомлений,
      // чтобы параллельный цикл поллера или рестарт бота не привели к дублю.
      seenOrderNums.add(num);
      recentlyNotifiedAt.set(num, nowTs);
      try {
        await markOrderNotified(num);
      } catch (e: any) {
        console.error(`markOrderNotified(${num}) failed:`, e?.message || e);
      }

      // ВСЕГДА уведомляем ответственного (даже если ответственный = создатель)
      if (responsible) {
        await notifyResponsible(num, responsible, summary);
      }
      // Рассылка руководителям — исключаем и ответственного, и создателя
      await notifyManagersAboutSheetOrder(num, summary, [responsible, creator]);
    }
  } catch (e: any) {
    console.error("pollNewSheetOrders error:", e?.message || e);
  } finally {
    pollInFlight = false;
  }
}

async function startSheetOrderPoller() {
  if (pollerStarted) return;
  pollerStarted = true;
  try {
    const res = await backfillNotifiedColumn();
    if (!res.columnFound) {
      console.log(
        `⚠️ Столбец "Уведомлено" не найден в листе "Заявки" — добавьте его, иначе будут возможны дубли уведомлений после перезапуска.`,
      );
      const orders = await getAllOrders();
      for (const o of orders) {
        const num = (o["№ заявки"] || "").toString().trim();
        if (num) seenOrderNums.add(num);
      }
      console.log(
        `🔍 Опрос таблицы: ${seenOrderNums.size} заявок учтено как уже виденные (через память).`,
      );
    } else {
      console.log(
        `🔍 Опрос таблицы: столбец "Уведомлено" найден. Заполнено пустых ячеек: ${res.filled} из ${res.total}.`,
      );
    }
  } catch (e: any) {
    console.error("startSheetOrderPoller init error:", e?.message || e);
  }
  // Бэкфилл "закрытых" заявок, чтобы при первом запуске не разослать уведомления о всех старых закрытиях
  try {
    const orders = await getAllOrders();
    let n97 = 0, n100 = 0;
    for (const o of orders) {
      const num = (o["№ заявки"] || "").toString().trim();
      if (!num) continue;
      if ((o["Дата закрытия 97%"] || "").toString().trim()) { seenClosed97.add(num); n97++; }
      if ((o["Дата закрытия 100%"] || "").toString().trim()) { seenClosed100.add(num); n100++; }
    }
    console.log(`🏁 Закрытия учтены: 97% — ${n97}, 100% — ${n100}`);
  } catch (e: any) {
    console.error("backfill closures error:", e?.message || e);
  }
  setInterval(() => {
    pollNewSheetOrders().catch((e) =>
      console.error("pollNewSheetOrders top-level error:", e?.message || e),
    );
    pollOrderClosures().catch((e) =>
      console.error("pollOrderClosures top-level error:", e?.message || e),
    );
  }, 60_000);
}

async function setupBotCommands() {
  try {
    await bot.telegram.setMyCommands([
      { command: "start", description: "Главное меню" },
      { command: "cancel", description: "Отменить текущее действие" },
      { command: "help", description: "Справка" },
    ]);
    console.log("✅ Bot commands registered");
  } catch (err) {
    console.error("Failed to set bot commands:", err);
  }
}

setupBotCommands();
bot.launch();
console.log("🤖 Telegram bot started!");
startSheetOrderPoller();

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
