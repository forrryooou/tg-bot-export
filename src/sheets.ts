import { google } from "googleapis";
import { GoogleAuth } from "google-auth-library";

// 1. Константы и ID таблицы
const SPREADSHEET_ID = "1W0zV2AtGacsS5mts1LPt5Z0KlEyBKqLgJzgSqXJ32r4";

const SHEETS = {
  orders: "Заявки",
  clients: "СПР. Клиенты",
  addresses: "СПР. Адреса",
  lists: "-- СПР. Списки",
  employees: "СПР. Сотрудники",
  works: "СПР. Спецификация работ",
  materials: "СПР. Спецификация материалов",
  operations: "Операции",
  users: "Пользователи",
};

// 2. Настройка авторизации через JSON-ключ
// Переменная GOOGLE_APPLICATION_CREDENTIALS должна указывать на путь к файлу ключа
const auth = new GoogleAuth({
  keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS,
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});

const sheets = google.sheets({ version: "v4", auth });

// 3. Переписанные сетевые обертки для работы напрямую с Google API

async function sheetGet(path: string) {
  // Извлекаем range из пути (старый формат: /v4/spreadsheets/{ID}/values/{range})
  const range = decodeURIComponent(path.split("/values/")[1]);
  
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: range,
  });
  return res.data;
}

async function sheetPost(path: string, body: any) {
  if (path.includes(":batchUpdate")) {
    const res = await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: body,
    });
    return res.data;
  }

  if (path.includes(":append")) {
    const range = decodeURIComponent(path.split("/values/")[1].split(":append")[0]);
    const res = await sheets.spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID,
      range: range,
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: body,
    });
    return res.data;
  }
}

async function sheetPut(path: string, body: any) {
  const range = decodeURIComponent(path.split("/values/")[1].split("?")[0]);
  
  const res = await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: range,
    valueInputOption: "USER_ENTERED",
    requestBody: body,
  });
  return res.data;
}

async function getSheetMeta() {
  const res = await sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    fields: "sheets.properties",
  });
  return res.data;
}

function encRange(sheet: string, range?: string) {
  const full = range ? `'${sheet}'!${range}` : `'${sheet}'`;
  return encodeURIComponent(full);
}

function basePath() {
  return `/v4/spreadsheets/${SPREADSHEET_ID}`;
}

export async function getSheetData(
  sheetName: string,
  range?: string
): Promise<string[][]> {
  const r = range
    ? encRange(sheetName, range)
    : encRange(sheetName);
  const data = await sheetGet(`${basePath()}/values/${r}`);
  return data.values || [];
}

export async function getSheetRows(sheetName: string): Promise<Record<string, string>[]> {
  const rows = await getSheetData(sheetName);
  if (rows.length < 2) return [];
  const headers = rows[0];
  return rows.slice(1).map((row) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, i) => {
      if (h) obj[h] = row[i] || "";
    });
    return obj;
  });
}

export async function appendRow(sheetName: string, values: string[]) {
  const r = encRange(sheetName);
  return sheetPost(
    `${basePath()}/values/${r}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    { values: [values] }
  );
}

export async function insertRowAt(
  sheetName: string,
  sheetId: number,
  rowIndex: number,
  values: string[]
) {
  await sheetPost(`${basePath()}:batchUpdate`, {
    requests: [
      {
        insertDimension: {
          range: {
            sheetId,
            dimension: "ROWS",
            startIndex: rowIndex,
            endIndex: rowIndex + 1,
          },
          inheritFromBefore: false,
        },
      },
    ],
  });

  const r = encRange(sheetName, `A${rowIndex + 1}`);
  return sheetPut(
    `${basePath()}/values/${r}?valueInputOption=USER_ENTERED`,
    { values: [values] }
  );
}

export async function updateCell(
  sheetName: string,
  cell: string,
  value: string
) {
  const r = encRange(sheetName, cell);
  return sheetPut(
    `${basePath()}/values/${r}?valueInputOption=USER_ENTERED`,
    { values: [[value]] }
  );
}

export async function updateRange(
  sheetName: string,
  range: string,
  values: string[][]
) {
  const r = encRange(sheetName, range);
  return sheetPut(
    `${basePath()}/values/${r}?valueInputOption=USER_ENTERED`,
    { values }
  );
}

export async function getClients(): Promise<Record<string, string>[]> {
  return getSheetRows(SHEETS.clients);
}

function normPhone(p: string): string {
  const d = (p || "").replace(/\D/g, "");
  return d.length > 10 ? d.slice(-10) : d;
}

export async function findClientByPhone(phone: string) {
  const data = await getSheetData(SHEETS.clients);
  if (data.length < 2) return undefined;
  const headers = data[0];
  const phoneIdx = headers.indexOf("Телефон");
  if (phoneIdx < 0) return undefined;
  const n = normPhone(phone);
  for (let i = 1; i < data.length; i++) {
    const row = data[i] || [];
    if (normPhone(row[phoneIdx] || "") === n) {
      const obj: Record<string, string> = {};
      headers.forEach((h, j) => {
        if (h && obj[h] === undefined) obj[h] = row[j] || "";
      });
      return obj;
    }
  }
  return undefined;
}

// Адреса берём из листа "Заявки" (СПР. Адреса больше не используется).
// Возвращаем уникальные адреса клиента по его телефону, с последним известным городом.
export async function getAddressesByPhone(phone: string) {
  const n = normPhone(phone);
  if (!n) return [];
  const data = await getSheetData(SHEETS.orders);
  if (data.length < 3) return [];
  const headers = data[0];
  const norm = (s: string) => (s || "").toString().trim().toLowerCase();
  const phoneIdx = headers.findIndex((h) => norm(h) === "телефон");
  const addrIdx = headers.findIndex((h) => norm(h) === "адрес");
  const cityIdx = headers.findIndex((h) => norm(h) === "город");
  if (phoneIdx < 0 || addrIdx < 0) return [];

  const seen = new Map<string, Record<string, string>>();
  // Идём с конца — чтобы взять самый свежий город по адресу.
  for (let i = data.length - 1; i >= 2; i--) {
    const row = data[i] || [];
    if (normPhone(row[phoneIdx] || "") !== n) continue;
    const addr = (row[addrIdx] || "").trim();
    if (!addr) continue;
    const key = addr.toLowerCase();
    if (seen.has(key)) continue;
    const city = cityIdx >= 0 ? (row[cityIdx] || "").trim() : "";
    seen.set(key, { Телефон: phone, Адрес: addr, Город: city });
  }
  return Array.from(seen.values());
}

// Адреса больше не пишем в отдельный лист — они живут только в "Заявки".
export async function appendAddressRow(_phone: string, _address: string, _city: string) {
  return;
}

export async function ensureAddressCity(_phone: string, _address: string, _city: string) {
  return;
}

// Обновляем поля Клиент / Источник в листе "СПР. Клиенты" по телефону.
// Если строки нет — добавляем новую.
export async function upsertClientByPhone(
  phone: string,
  clientName: string,
  source: string,
): Promise<void> {
  try {
    const data = await getSheetData(SHEETS.clients);
    const headers = data[0] || [];
    if (!headers.length) {
      await appendRow(SHEETS.clients, ["", clientName, phone, source]);
      return;
    }
    const norm = (s: string) => (s || "").toString().trim().toLowerCase();
    const phoneIdx = headers.findIndex((h) => norm(h) === "телефон");
    const nameIdx = headers.findIndex((h) => norm(h) === "клиент");
    const srcIdx = headers.findIndex((h) => norm(h) === "источник");
    if (phoneIdx < 0) return;

    const target = normPhone(phone);
    let foundRow = -1;
    for (let i = 1; i < data.length; i++) {
      if (normPhone((data[i] || [])[phoneIdx] || "") === target) {
        foundRow = i + 1; // 1-indexed sheet row
        break;
      }
    }
    if (foundRow === -1) {
      // Нет такого клиента — добавляем
      const row: string[] = headers.map((h) => {
        const k = norm(h);
        if (k === "телефон") return phone || "";
        if (k === "клиент") return clientName || "";
        if (k === "источник") return source || "";
        return "";
      });
      await appendRow(SHEETS.clients, row);
      return;
    }
    // Обновляем имя/источник, если они переданы и отличаются.
    const existing = data[foundRow - 1] || [];
    if (nameIdx >= 0 && clientName != null) {
      const cur = (existing[nameIdx] || "").trim();
      if ((clientName || "").trim() && cur !== (clientName || "").trim()) {
        await updateCell(SHEETS.clients, `${colLetter(nameIdx)}${foundRow}`, clientName);
      }
    }
    if (srcIdx >= 0 && source != null) {
      const cur = (existing[srcIdx] || "").trim();
      if ((source || "").trim() && cur !== (source || "").trim()) {
        await updateCell(SHEETS.clients, `${colLetter(srcIdx)}${foundRow}`, source);
      }
    }
  } catch (e: any) {
    console.error(`upsertClientByPhone(${phone}) error:`, e?.message || e);
  }
}

export async function getEmployees(): Promise<Record<string, string>[]> {
  const rows = await getSheetRows(SHEETS.employees);
  return rows.filter(
    (e) =>
      e["Закрыть Доступ"] !== "TRUE" &&
      !(e["Дата увольнения"] && e["Дата увольнения"].trim() !== "")
  );
}

export async function getEmployeeByTgId(tgId: string) {
  const employees = await getEmployees();
  return employees.find((e) => e["ТГ ID"] === tgId);
}

export async function getEmployeesByCity(city: string) {
  const employees = await getEmployees();
  return employees.filter((e) => e["Город"] === city);
}

export async function getForemanByCity(city: string): Promise<Record<string, string> | undefined> {
  if (!city) return undefined;
  const employees = await getEmployees();
  return employees.find(
    (e) =>
      (e["Город"] || "").trim() === city.trim() &&
      (e["Должность"] || "").trim() === "Прораб"
  );
}

// Surcharge stored in JSON as a fraction (0.1 = 10%). In the sheet column it is "10%".
// Normalizes both representations to UI percent string ("10").
export function parseSurchargeToPercent(jsonVal: any, sheetVal: any): string {
  const fromJson = jsonVal == null ? "" : String(jsonVal).trim();
  if (fromJson) {
    const cleaned = fromJson.replace(/\s/g, "").replace(",", ".").replace("%", "");
    const n = parseFloat(cleaned);
    if (!isNaN(n) && n > 0) {
      // Если уже в процентах (>1) — берём как есть, иначе доля × 100
      const pct = fromJson.includes("%") || n > 1 ? n : n * 100;
      const r = Math.round(pct * 100) / 100;
      return Number.isInteger(r) ? String(r) : String(r);
    }
  }
  const fromSheet = sheetVal == null ? "" : String(sheetVal).trim();
  if (fromSheet) {
    const cleaned = fromSheet.replace(/\s/g, "").replace(",", ".").replace("%", "");
    const n = parseFloat(cleaned);
    if (!isNaN(n) && n > 0) {
      const pct = fromSheet.includes("%") || n > 1 ? n : n * 100;
      const r = Math.round(pct * 100) / 100;
      return Number.isInteger(r) ? String(r) : String(r);
    }
  }
  return "";
}

export async function getLists() {
  const rows = await getSheetData(SHEETS.lists);
  if (rows.length < 2) return {};

  const headers = rows[0];
  const result: Record<string, string[]> = {};

  const colGroups: { name: string; idx: number }[] = [];
  for (let i = 0; i < headers.length; i++) {
    if (headers[i]) colGroups.push({ name: headers[i], idx: i });
  }

  for (const col of colGroups) {
    result[col.name] = [];
    for (let r = 1; r < rows.length; r++) {
      const val = rows[r]?.[col.idx];
      if (val) result[col.name].push(val);
    }
  }

  return result;
}

export async function getWorkCategories(city?: string): Promise<string[]> {
  const lists = await getLists();
  const ordered = lists["Категория работ"] || [];
  if (city) {
    const works = await getSheetRows(SHEETS.works);
    const present = new Set<string>();
    for (const w of works) {
      if (w["Город"] === city && w["Категория"]) present.add(w["Категория"]);
    }
    if (present.size > 0) {
      // Фильтруем по наличию работ в городе, но порядок берём из Списков
      const filtered = ordered.filter((c) => present.has(c));
      // На случай, если в Работах есть категории, отсутствующие в Списках — добавим в конец
      for (const c of present) {
        if (!filtered.includes(c)) filtered.push(c);
      }
      return filtered;
    }
  }
  return ordered;
}

export async function getWorksByCategory(
  category: string,
  city: string
): Promise<Record<string, string>[]> {
  const works = await getSheetRows(SHEETS.works);
  return works.filter(
    (w) => w["Категория"] === category && w["Город"] === city
  );
}

export async function searchWorks(
  query: string,
  city: string,
): Promise<Record<string, string>[]> {
  const q = (query || "").trim().toLowerCase();
  if (!q) return [];
  const works = await getSheetRows(SHEETS.works);
  return works.filter((w) => {
    if (city && w["Город"] !== city) return false;
    const name = (w["Название работы"] || "").toLowerCase();
    const cat = (w["Категория"] || "").toLowerCase();
    return name.includes(q) || cat.includes(q);
  });
}

export async function getMaterials(): Promise<Record<string, string>[]> {
  return getSheetRows(SHEETS.materials);
}

export async function getOrders(limit = 20): Promise<Record<string, string>[]> {
  const rows = await getSheetRows(SHEETS.orders);
  return rows.slice(0, limit);
}

export async function getAllOrders(): Promise<Record<string, string>[]> {
  return getSheetRows(SHEETS.orders);
}

export function cleanName(v: any): string {
  return String(v ?? "").replace(/[\s\u00A0]+/g, " ").trim();
}

function parseAmount(v: any): number {
  const n = parseFloat((v || "0").toString().replace(/\s/g, "").replace(",", "."));
  return isNaN(n) ? 0 : n;
}

function isPlainNumeric(s: string): boolean {
  return /^-?\d+(\.\d+)?$/.test((s || "").toString().trim());
}

function excelSerialToDate(serial: number): Date {
  const utcMillis = Math.round((serial - 25569) * 86400000);
  return new Date(utcMillis);
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+\-]\d{2}:?\d{2})?)?$/;

export function normalizeDateField(v: any): string {
  if (v == null) return "";
  let s = String(v).trim();
  if (!s) return "";
  if (/^\d{1,2}\.\d{1,2}\.\d{4}/.test(s)) return s;
  const isoM = s.match(ISO_RE);
  if (isoM) {
    const yyyy = isoM[1];
    if (yyyy === "1899") return "";
    return `${isoM[3]}.${isoM[2]}.${yyyy}`;
  }
  const parts = s.split(/\s+/);
  if (parts.length >= 1 && isPlainNumeric(parts[0])) {
    const num = parseFloat(parts[0]);
    const d = excelSerialToDate(num);
    if (!isNaN(d.getTime())) {
      const dd = String(d.getUTCDate()).padStart(2, "0");
      const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      const yyyy = d.getUTCFullYear();
      return `${dd}.${mm}.${yyyy}`;
    }
  }
  return s;
}

export function normalizeTimeField(v: any): string {
  if (v == null) return "";
  const s = String(v).trim();
  if (!s) return "";
  if (/^\d{1,2}:\d{2}/.test(s)) return s;
  const isoM = s.match(ISO_RE);
  if (isoM && isoM[4] != null && isoM[5] != null) {
    return `${isoM[4]}:${isoM[5]}`;
  }
  const parts = s.split(/\s+/);
  for (const p of parts) {
    if (isPlainNumeric(p)) {
      const num = parseFloat(p);
      const frac = num - Math.floor(num);
      if (frac > 0 && frac < 1) {
        const totalMin = Math.round(frac * 24 * 60);
        const hh = String(Math.floor(totalMin / 60)).padStart(2, "0");
        const mm = String(totalMin % 60).padStart(2, "0");
        return `${hh}:${mm}`;
      }
    }
  }
  return s;
}

export function normalizeDateTimeField(v: any): { date: string; time: string } {
  if (v == null) return { date: "", time: "" };
  const s = String(v).trim();
  if (!s) return { date: "", time: "" };
  const isoM = s.match(ISO_RE);
  if (isoM) {
    return { date: normalizeDateField(s), time: normalizeTimeField(s) };
  }
  const parts = s.split(/\s+/);
  if (parts.length >= 2 && isPlainNumeric(parts[0]) && isPlainNumeric(parts[1])) {
    return { date: normalizeDateField(parts[0]), time: normalizeTimeField(parts[1]) };
  }
  if (isPlainNumeric(s)) {
    const num = parseFloat(s);
    const intPart = Math.floor(num);
    const frac = num - intPart;
    return {
      date: normalizeDateField(String(intPart)),
      time: frac > 0 ? normalizeTimeField(String(frac)) : "",
    };
  }
  return { date: s, time: "" };
}

export function normalizeNumber(v: any): string {
  if (v == null) return "";
  const s = String(v).trim();
  if (!s) return "";
  const cleaned = s.replace(/\s/g, "").replace(",", ".");
  const n = parseFloat(cleaned);
  if (isNaN(n)) return s;
  const r = Math.round(n * 100) / 100;
  if (Number.isInteger(r)) return String(r);
  return String(r);
}

export function filterOrdersForEmployee(
  orders: Record<string, string>[],
  emp: Record<string, string> | undefined
): Record<string, string>[] {
  if (!emp) return [];
  const role = (emp["Должность"] || "").trim();
  const name = (emp["Сотрудник"] || "").trim();
  const city = (emp["Город"] || "").trim();
  const normRole = role.replace(/ё/g, "е");
  return orders.filter((o) => {
    if (!o["№ заявки"]) return false;
    const status = (o["Статус"] || "").trim();
    const orderCity = (o["Город"] || "").trim();
    const responsible = (o["Ответственный"] || "").trim();
    const ostatok = parseAmount(o["Остаток"]);

    if (status === "Сделана 100%") return false;
    if (normRole === "Мастер" || normRole === "Наемник") {
      // Мастер/Наемник видит только заявки в статусе "Новая" или "В работе",
      // где он указан ответственным.
      if (status !== "Новая" && status !== "В работе") return false;
      return responsible === name;
    }
    if (role === "Прораб") {
      if (city && orderCity !== city) return false;
      if (status === "Отказ") return false;
      return true;
    }
    if (role === "Диспетчер") {
      if (city && orderCity !== city) return false;
      return status === "Новая" || status === "Сделано 97%" || status === "Сделана 97%" || ostatok > 0;
    }
    if (role === "Руководитель") return true;
    return false;
  });
}

export async function getOrdersForEmployee(
  emp: Record<string, string> | undefined,
  limit = 30
): Promise<Record<string, string>[]> {
  const rows = await getSheetRows(SHEETS.orders);
  return filterOrdersForEmployee(rows, emp).slice(0, limit);
}

export async function getOrderDatesForEmployee(
  emp: Record<string, string> | undefined,
  year: number,
  month: number
): Promise<Set<string>> {
  const rows = await getSheetRows(SHEETS.orders);
  const filtered = filterOrdersForEmployee(rows, emp);
  return collectDates(filtered, year, month);
}

function collectDates(orders: Record<string, string>[], year: number, month: number): Set<string> {
  const mm = String(month + 1).padStart(2, "0");
  const yy = String(year);
  const set = new Set<string>();
  for (const o of orders) {
    const d = (o["Дата исполнения"] || "").trim();
    if (!d) continue;
    const parts = d.split(".");
    if (parts.length === 3 && parts[1] === mm && parts[2] === yy) set.add(d);
  }
  return set;
}

export type DateColor = "red" | "yellow" | "gray";

function parseDmy(d: string): Date | null {
  const parts = d.split(".");
  if (parts.length !== 3) return null;
  const dd = parseInt(parts[0], 10);
  const mm = parseInt(parts[1], 10);
  const yy = parseInt(parts[2], 10);
  if (isNaN(dd) || isNaN(mm) || isNaN(yy)) return null;
  return new Date(yy, mm - 1, dd);
}

function collectDateStatuses(
  orders: Record<string, string>[],
  year: number,
  month: number,
): Map<string, DateColor> {
  const mm = String(month + 1).padStart(2, "0");
  const yy = String(year);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const result = new Map<string, DateColor>();
  const priority: Record<DateColor, number> = { red: 3, yellow: 2, gray: 1 };
  for (const o of orders) {
    const d = (o["Дата исполнения"] || "").trim();
    if (!d) continue;
    const parts = d.split(".");
    if (parts.length !== 3 || parts[1] !== mm || parts[2] !== yy) continue;
    const status = (o["Статус"] || "").trim();
    let color: DateColor | null = null;
    if (status === "Новая" || status === "В работе") {
      const dt = parseDmy(d);
      color = dt && dt.getTime() < today.getTime() ? "red" : "yellow";
    } else if (status === "Сделано 97%" || status === "Сделана 97%" || status === "Отказ") {
      color = "gray";
    }
    if (!color) continue;
    const prev = result.get(d);
    if (!prev || priority[color] > priority[prev]) result.set(d, color);
  }
  return result;
}

export async function getOrderDateStatusesForEmployee(
  emp: Record<string, string> | undefined,
  year: number,
  month: number,
): Promise<Map<string, DateColor>> {
  const rows = await getSheetRows(SHEETS.orders);
  const filtered = filterOrdersForEmployee(rows, emp);
  return collectDateStatuses(filtered, year, month);
}

export async function getEditableOrderDateStatusesForEmployee(
  emp: Record<string, string> | undefined,
  year: number,
  month: number,
): Promise<Map<string, DateColor>> {
  const rows = await getSheetRows(SHEETS.orders);
  const filtered = filterEditableOrdersForEmployee(rows, emp);
  return collectDateStatuses(filtered, year, month);
}

export function filterEditableOrdersForEmployee(
  orders: Record<string, string>[],
  emp: Record<string, string> | undefined
): Record<string, string>[] {
  if (!emp) return [];
  const role = (emp["Должность"] || "").trim();
  const name = (emp["Сотрудник"] || "").trim();
  const city = (emp["Город"] || "").trim();
  const normRole = role.replace(/ё/g, "е");
  return orders.filter((o) => {
    if (!o["№ заявки"]) return false;
    const status = (o["Статус"] || "").trim();
    const orderCity = (o["Город"] || "").trim();
    const responsible = (o["Ответственный"] || "").trim();
    if (status === "Сделана 100%") return false;
    if (normRole === "Мастер" || normRole === "Наемник") {
      if (responsible !== name) return false;
      return status === "Новая" || status === "В работе";
    }
    if (normRole === "Прораб") {
      if (city && orderCity !== city) return false;
      return status === "Новая" || status === "В работе";
    }
    if (normRole === "Диспетчер") {
      if (city && orderCity !== city) return false;
      return status === "Новая";
    }
    if (normRole === "Руководитель") return true;
    return false;
  });
}

export async function getEditableOrderDatesForEmployee(
  emp: Record<string, string> | undefined,
  year: number,
  month: number,
): Promise<Set<string>> {
  const rows = await getSheetRows(SHEETS.orders);
  const filtered = filterEditableOrdersForEmployee(rows, emp);
  return collectDates(filtered, year, month);
}

export async function getEditableOrdersByDate(
  date: string,
  emp: Record<string, string> | undefined,
): Promise<Record<string, string>[]> {
  const rows = await getOrdersByExecutionDate(date);
  return filterEditableOrdersForEmployee(rows, emp);
}

export async function getOrderByNumber(num: string) {
  const rows = await getSheetRows(SHEETS.orders);
  return rows.find((r) => r["№ заявки"] === num);
}

export async function getCityForPhoneAddress(phone: string, address: string): Promise<string> {
  const norm = (s: string) => (s || "").toString().trim().toLowerCase();
  const targetAddr = norm(address);
  const targetPhone = normPhone(phone);
  if (!targetPhone) return "";

  // Источник — только лист "Заявки". СПР. Адреса больше не используется.
  try {
    const data = await getSheetData(SHEETS.orders);
    if (data.length >= 3) {
      const headers = data[0];
      const phoneIdx = headers.findIndex((h) => norm(h) === "телефон");
      const addrIdx = headers.findIndex((h) => norm(h) === "адрес");
      const cityIdx = headers.findIndex((h) => norm(h) === "город");
      if (phoneIdx >= 0 && addrIdx >= 0 && cityIdx >= 0) {
        for (let i = data.length - 1; i >= 2; i--) {
          const row = data[i] || [];
          if (normPhone(row[phoneIdx] || "") !== targetPhone) continue;
          if (norm(row[addrIdx] || "") !== targetAddr) continue;
          const c = (row[cityIdx] || "").trim();
          if (c) return c;
        }
      }
    }
  } catch (e: any) {
    console.error("getCityForPhoneAddress orders error:", e?.message || e);
  }

  return "";
}

export async function getNextOrderNumber(): Promise<string> {
  const data = await getSheetData(SHEETS.orders, "B3:B100");
  let maxNum = 0;
  for (const row of data) {
    const n = parseInt(row[0], 10);
    if (!isNaN(n) && n > maxNum) maxNum = n;
  }
  return String(maxNum + 1);
}

interface OrderData {
  phone: string;
  clientName: string;
  source: string;
  address: string;
  city: string;
  responsible: string;
  date: string;
  time: string;
  comment: string;
  createdBy: string;
  createdByRole: string;
  transport: string;
  mileage: string;
  tripCost: string;
  surchargePercent: string;
  works: Array<{ category: string; name: string; quantity: string; unit: string; price: string; executor: string; }>;
  materials: Array<{ name: string; unit: string; quantity: string; price: string; priceWithDiscount: string; shop: string; discount: string; cost?: string; receipt?: string; }>;
  salary: Array<{ employee: string; role: string; amount: string; isExecutor: string; type?: string; }>;
  operations: Array<{ date: string; amount: string; account: string; article: string; }>;
}

function dec2(v: any): string {
  if (v === null || v === undefined || v === "") return "";
  const n = parseFloat(String(v).replace(/\s/g, "").replace(",", "."));
  if (isNaN(n)) return String(v);
  const rounded = Math.round(n * 100) / 100;
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded.toFixed(2).replace(/0$/, "").replace(".", ",");
}

async function buildOrderPayload(orderData: OrderData, orderNum: string, status: string) {
  const safeDate = normalizeDateField(orderData.date) || (orderData.date || "").toString().trim();
  const safeTime = normalizeTimeField(orderData.time) || (orderData.time || "").toString().trim();
  const totalWorks = orderData.works.reduce(
    (s, w) => s + parseFloat(w.price || "0") * parseFloat(w.quantity || "1"), 0
  );
  const totalMaterials = orderData.materials.reduce(
    (s, m) => s + parseFloat(m.price || "0") * parseFloat(m.quantity || "1"), 0
  );
  for (const m of orderData.materials) {
    const shopL = (m.shop || "").trim().toLowerCase();
    const isWarehouse = shopL.includes("склад");
    if (!isWarehouse) continue;
    const manualCost = parseFloat((m.cost || "").toString().replace(/\s/g, "").replace(",", ".")) || 0;
    if (manualCost > 0) {
      m.priceWithDiscount = String(manualCost);
      continue;
    }
    // Себестоимость со склада — всегда по FIFO для всех ролей
    const qty = parseFloat((m.quantity || "1").toString().replace(/\s/g, "").replace(",", ".")) || 1;
    try {
      const fifo = await computeWarehouseFifoCost(m.name, qty, orderData.city);
      if (fifo.unitCost > 0) {
        m.priceWithDiscount = String(fifo.unitCost);
        m.cost = String(fifo.unitCost);
        continue;
      }
    } catch (e: any) {
      console.error("FIFO cost error for", m.name, e?.message || e);
    }
    // Фолбэк: если FIFO не дал цену, берём "Цена за ед. (посл. покупка)" из Остатков
    try {
      const wh = await getWarehouseCost(m.name, orderData.city);
      if (wh > 0) {
        m.priceWithDiscount = String(wh);
        m.cost = String(wh);
      }
    } catch (e: any) {
      console.error("warehouse cost error for", m.name, e?.message || e);
    }
  }
  const totalMaterialsDisc = orderData.materials.reduce(
    (s, m) => s + parseFloat(m.priceWithDiscount || m.price || "0") * parseFloat(m.quantity || "1"), 0
  );
  type SalaryAgg = { employee: string; role: string; zpAuto: number; zpManual: number; bonus: number; penalty: number; isExecutor: string };
  const salaryGroups = new Map<string, SalaryAgg>();
  for (const s of (orderData.salary || []) as any[]) {
    const employee = cleanName(s.employee);
    if (!employee) continue;
    const role = cleanName(s.role);
    const key = `${employee}|||${role}`;
    const amt = Math.abs(parseFloat(s.amount || "0"));
    if (!salaryGroups.has(key)) {
      salaryGroups.set(key, { employee, role, zpAuto: 0, zpManual: 0, bonus: 0, penalty: 0, isExecutor: s.isExecutor || "" });
    }
    const g = salaryGroups.get(key)!;
    if (s.type === "bonus") g.bonus += amt;
    else if (s.type === "penalty") g.penalty += amt;
    else if (s.manual === true) g.zpManual += amt;
    else g.zpAuto += amt;
    if (s.isExecutor === "FALSE") g.isExecutor = "FALSE";
    else if (s.isExecutor === "TRUE" && g.isExecutor !== "FALSE") g.isExecutor = "TRUE";
  }
  const salaryAggregated = Array.from(salaryGroups.values());
  const totalSalary = salaryAggregated.reduce((s, g) => s + g.zpAuto + g.zpManual + g.bonus - g.penalty, 0);
  const isHired = (role: string) => (role || "").replace(/ё/g, "е").toLowerCase() === "наемник";
  const totalSalaryNoHired = salaryAggregated
    .filter((g) => !isHired(g.role))
    .reduce((s, g) => s + g.zpAuto + g.zpManual + g.bonus - g.penalty, 0);

  const dec = (v: any): string => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    if (s === "") return "";
    const n = parseFloat(s.replace(/\s/g, "").replace(",", "."));
    if (isNaN(n)) return s.replace(".", ",");
    const rounded = Math.round(n * 100) / 100;
    if (Number.isInteger(rounded)) return String(rounded);
    return rounded.toFixed(2).replace(/0$/, "").replace(".", ",");
  };
  const jsonPayload = JSON.stringify({
    request: [{
      "Дата заявки": safeDate,
      "№ заявки": orderNum,
      Статус: status,
      Телефон: orderData.phone,
      Адрес: orderData.address,
      Город: orderData.city,
      Ответственный: cleanName(orderData.responsible),
      "Создал заявку": cleanName(orderData.createdBy),
      "Дата исполнения": safeDate,
      "Время исполнения": safeTime,
      Комментарий: orderData.comment,
      Транспорт: orderData.transport,
      Километраж: orderData.mileage,
      "Выезд сумма": dec2(orderData.tripCost),
      "Сумма работ Факт": formatNum(totalWorks),
      "Сумма материалов": formatNum(totalMaterials),
      "Сумма материалов со скидкой": formatNum(totalMaterialsDisc),
      "Итог ЗП (без наемников)": dec2(totalSalaryNoHired),
      "Итог ЗП": dec2(totalSalary),
      "% наценки ручн": orderData.surchargePercent
        ? String(Math.round(((parseFloat(orderData.surchargePercent) || 0) / 100) * 10000) / 10000)
        : "",
    }],
    client: [{ Клиент: orderData.clientName, Телефон: orderData.phone, Источник: orderData.source, new: "FALSE" }],
    address: [{ Телефон: orderData.phone, Адрес: orderData.address, new: "FALSE" }],
    works: orderData.works.map((w, i) => {
      const isManualPrice = (w as any).priceOverride === true;
      const row: any = {
        "№ заявки": orderNum, "№": String(i + 1),
        "Категория работ": cleanName(w.category), "Название работы": cleanName(w.name),
        "Кол-во": dec(w.quantity), "Ед изм": w.unit,
        Стоимость: dec(w.price),
        Сумма: dec2(parseFloat(w.price || "0") * parseFloat(w.quantity || "1")),
        "Сотрудник Должность": cleanName(w.executor),
      };
      if (isManualPrice) row["Стоимость (ручн)"] = dec(w.price);
      return row;
    }),
    materials: orderData.materials.map((m, i) => ({
      "№ заявки": orderNum, "№": String(i + 1),
      "Наименование материала": cleanName(m.name), "Ед изм": m.unit,
      "Кол-во": dec(m.quantity),
      "Цена за ед (ручн)": dec(m.price), "Цена за ед (продажа)": dec(m.price),
      "Сумма без скидки": dec2(parseFloat(m.price || "0") * parseFloat(m.quantity || "1")),
      "Скидка магазина": (() => {
        const s = (m.discount || "").toString().trim();
        if (!s) return "";
        const n = parseFloat(s.replace("%", "").replace(",", "."));
        if (!isFinite(n) || n === 0) return "";
        const frac = s.includes("%") || n > 1 ? n / 100 : n;
        return String(Math.round(frac * 10000) / 10000).replace(".", ",");
      })(),
      "Сумма со скидкой": dec2(parseFloat(m.priceWithDiscount || m.price || "0") * parseFloat(m.quantity || "1")),
      "Сумма за ед. со склада (ручн)": m.cost ? dec2(m.cost) : "",
      Маржа: dec2((parseFloat(m.price || "0") - parseFloat(m.priceWithDiscount || m.price || "0")) * parseFloat(m.quantity || "1")),
      Магазин: m.shop,
      "Ссылка на чек": m.receipt || "",
      Город: orderData.city || "",
    })),
    salary: salaryAggregated.map((g, i) => {
      const zpTotal = g.zpAuto + g.zpManual;
      const net = zpTotal + g.bonus - g.penalty;
      const row: any = {
        "№ заявки": orderNum, "№": String(i + 1),
        Сотрудник: cleanName(g.employee),
        Должность: cleanName(g.role),
        "ЗП (ручн)": g.zpManual > 0 ? dec2(g.zpManual) : "",
        "ЗП": zpTotal > 0 ? dec2(zpTotal) : "",
        "Премия": dec2(g.bonus),
        "Штраф": dec2(-g.penalty),
        Сумма: dec2(net),
      };
      if (g.isExecutor === "FALSE") row["Исполнитель"] = "FALSE";
      else if (g.isExecutor === "TRUE") row["Исполнитель"] = "TRUE";
      row.rawEntries = (orderData.salary || []).filter(
        (s: any) => (s.employee || "").trim() === g.employee && (s.role || "").trim() === g.role
      ).map((s: any) => ({
        ...s,
        amount: dec2(s.amount),
      }));
      return row;
    }),
    operations: orderData.operations.map((o) => ({
      "Дата операции": normalizeDateField(o.date) || safeDate,
      Сумма: dec2(o.amount),
      Счет: o.account,
      Статья: "Оплата от клиента",
      "№ заявки": orderNum,
      Ответственный: cleanName(orderData.createdBy),
    })),
  });

  const record: Record<string, string> = {
    "№ заявки": orderNum,
    "Статус": status,
    "Телефон": orderData.phone,
    "Адрес": orderData.address,
    "Город": orderData.city,
    "Ответственный": cleanName(orderData.responsible),
    "Дата заявки": safeDate,
    "Дата исполнения": safeDate,
    "Время исполнения": safeTime,
    "Комментарий": orderData.comment,
    "Сумма работ Факт": formatNum(totalWorks),
    "Сумма материалов": formatNum(totalMaterials),
    "Сумма материалов со скидкой": formatNum(totalMaterialsDisc),
    "Итог ЗП (без наемников)": formatNum(totalSalaryNoHired),
    "Итог ЗП": formatNum(totalSalary),
    "Транспорт": orderData.transport,
    "Километраж": dec(orderData.mileage),
    "Выезд сумма": dec2(orderData.tripCost),
    "% наценки ручн": orderData.surchargePercent ? `${dec(orderData.surchargePercent)}%` : "",
    "Создал заявку": orderData.createdBy,
    "json": jsonPayload,
  };

  const sheetHeaders = (await getSheetData(SHEETS.orders))[0] || [];
  if (!sheetHeaders.length) {
    throw new Error("Не удалось прочитать заголовки листа заявок");
  }
  const norm = (s: string) => (s || "").toString().trim().toLowerCase();
  const recMap = new Map<string, string>();
  for (const k of Object.keys(record)) recMap.set(norm(k), record[k]);
  if (!sheetHeaders.some((h) => norm(h) === "json")) {
    throw new Error('В таблице заявок не найдена колонка с заголовком "json"');
  }
  const rowValues = sheetHeaders.map((h) => {
    const v = recMap.get(norm(h));
    return v != null ? v : "";
  });

  const tripCostVal = parseFloat(orderData.tripCost || "0");
  return {
    rowValues, totalWorks, totalMaterials, totalMaterialsDisc, totalSalary,
    finalTotal: totalWorks + totalMaterialsDisc + tripCostVal,
  };
}

export async function createOrder(orderData: {
  phone: string;
  clientName: string;
  source: string;
  address: string;
  city: string;
  responsible: string;
  date: string;
  time: string;
  comment: string;
  createdBy: string;
  createdByRole: string;
  transport: string;
  mileage: string;
  tripCost: string;
  surchargePercent: string;
  works: Array<{
    category: string;
    name: string;
    quantity: string;
    unit: string;
    price: string;
    executor: string;
  }>;
  materials: Array<{
    name: string;
    unit: string;
    quantity: string;
    price: string;
    priceWithDiscount: string;
    shop: string;
    discount: string;
  }>;
  salary: Array<{
    employee: string;
    role: string;
    amount: string;
    isExecutor: string;
  }>;
  operations: Array<{
    date: string;
    amount: string;
    account: string;
    article: string;
  }>;
}, status: string = "Новая") {
  const orderNum = await getNextOrderNumber();
  const payload = await buildOrderPayload(orderData as OrderData, orderNum, status);
  await insertRowAt(SHEETS.orders, 2109949252, 2, payload.rowValues);

  // Создаём или обновляем клиента в "СПР. Клиенты" по телефону
  await upsertClientByPhone(orderData.phone, orderData.clientName, orderData.source);
  // Адреса больше не пишем в "СПР. Адреса" — они хранятся только в "Заявки".

  const opSafeDate = normalizeDateField(orderData.date) || (orderData.date || "").toString().trim();
  const opResponsible = cleanName((orderData as any).filledBy || orderData.createdBy);
  for (const op of orderData.operations) {
    if (!op.amount || parseFloat(op.amount) === 0) continue;
    await appendRow(SHEETS.operations, [
      "",
      normalizeDateField(op.date) || opSafeDate,
      dec2(op.amount),
      op.account || "",
      "Оплата от клиента",
      orderNum,
      opResponsible,
    ]);
  }

  return {
    orderNum,
    totalWorks: payload.totalWorks,
    totalMaterialsDisc: payload.totalMaterialsDisc,
    finalTotal: payload.finalTotal,
    totalSalary: payload.totalSalary,
  };
}

function colLetter(idx: number): string {
  let n = idx;
  let s = "";
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

export async function updateOrderField(orderNum: string, fieldName: string, value: string): Promise<void> {
  const data = await getSheetData(SHEETS.orders);
  if (data.length < 3) throw new Error("Лист заявок пуст");
  const headers = data[0];
  const colIdx = headers.indexOf(fieldName);
  if (colIdx < 0) throw new Error(`Колонка "${fieldName}" не найдена`);
  for (let i = 2; i < data.length; i++) {
    if ((data[i]?.[1] || "").toString().trim() === orderNum.toString().trim()) {
      const cell = `${colLetter(colIdx)}${i + 1}`;
      await updateCell(SHEETS.orders, cell, value);
      return;
    }
  }
  throw new Error(`Заявка №${orderNum} не найдена`);
}

export async function isOrderBeingEdited(orderNum: string): Promise<boolean> {
  try {
    const data = await getSheetData(SHEETS.orders);
    if (data.length < 3) return false;
    const headers = data[0];
    const colIdx = headers.indexOf("Редактируется");
    if (colIdx < 0) return false;
    for (let i = 2; i < data.length; i++) {
      if ((data[i]?.[1] || "").toString().trim() === orderNum.toString().trim()) {
        const v = (data[i]?.[colIdx] || "").toString().trim().toUpperCase();
        return v === "TRUE" || v === "ИСТИНА" || v === "✓" || v === "ДА";
      }
    }
    return false;
  } catch (e: any) {
    console.error(`isOrderBeingEdited(${orderNum}) error:`, e?.message || e);
    return false;
  }
}

export async function setOrderEditingFlag(orderNum: string, value: boolean): Promise<void> {
  try {
    await updateOrderField(orderNum, "Редактируется", value ? "TRUE" : "FALSE");
  } catch (e: any) {
    console.error(`setOrderEditingFlag(${orderNum}, ${value}) error:`, e?.message || e);
  }
}

export async function markOrderNotified(orderNum: string): Promise<void> {
  try {
    await updateOrderField(orderNum, "Уведомлено", "да");
  } catch (e: any) {
    console.error(`markOrderNotified(${orderNum}) error:`, e?.message || e);
  }
}

export async function backfillNotifiedColumn(): Promise<{
  columnFound: boolean;
  filled: number;
  total: number;
}> {
  const data = await getSheetData(SHEETS.orders);
  if (data.length < 3) return { columnFound: false, filled: 0, total: 0 };
  const headers = data[0];
  const colIdx = headers.indexOf("Уведомлено");
  if (colIdx < 0) return { columnFound: false, filled: 0, total: 0 };

  const startRow = 3;
  const endRow = data.length;
  const values: string[][] = [];
  let filled = 0;
  let total = 0;
  for (let i = 2; i < data.length; i++) {
    const num = (data[i]?.[1] || "").toString().trim();
    const current = (data[i]?.[colIdx] || "").toString().trim();
    if (num) total++;
    if (num && !current) {
      values.push(["да"]);
      filled++;
    } else {
      values.push([current]);
    }
  }
  if (filled > 0) {
    const letter = colLetter(colIdx);
    const range = `${letter}${startRow}:${letter}${endRow}`;
    await updateRange(SHEETS.orders, range, values);
  }
  return { columnFound: true, filled, total };
}

export async function getOrderResponsible(orderNum: string): Promise<string | null> {
  const data = await getSheetData(SHEETS.orders);
  if (data.length < 3) return null;
  const headers = data[0];
  const respIdx = headers.indexOf("Ответственный");
  if (respIdx < 0) return null;
  for (let i = 2; i < data.length; i++) {
    if ((data[i]?.[1] || "").toString().trim() === orderNum.toString().trim()) {
      return (data[i]?.[respIdx] || "").toString().trim();
    }
  }
  return null;
}

export async function getEmployeeByName(name: string) {
  const employees = await getEmployees();
  const target = name.trim();
  return employees.find((e) => (e["Сотрудник"] || "").trim() === target);
}

export async function findOrderRowNumber(orderNum: string): Promise<number | null> {
  const data = await getSheetData(SHEETS.orders);
  for (let i = 2; i < data.length; i++) {
    if ((data[i]?.[1] || "").toString().trim() === orderNum.toString().trim()) {
      return i + 1;
    }
  }
  return null;
}

export async function getOperationsByOrderNum(
  orderNum: string,
): Promise<Array<{ date: string; amount: string; account: string; article: string }>> {
  const data = await getSheetData(SHEETS.operations);
  if (data.length < 2) return [];
  const headers = data[0];
  const orderIdx = headers.indexOf("№ заявки");
  const dateIdx = headers.indexOf("Дата операции");
  const sumIdx = headers.indexOf("Сумма");
  const accIdx = headers.indexOf("Счет");
  const artIdx = headers.indexOf("Статья");
  if (orderIdx < 0) return [];
  const out: Array<{ date: string; amount: string; account: string; article: string }> = [];
  for (let i = 1; i < data.length; i++) {
    if ((data[i]?.[orderIdx] || "").toString().trim() !== orderNum.toString().trim()) continue;
    out.push({
      date: dateIdx >= 0 ? normalizeDateField(data[i]?.[dateIdx] || "") : "",
      amount: sumIdx >= 0 ? normalizeNumber(data[i]?.[sumIdx] || "0") : "0",
      account: accIdx >= 0 ? (data[i]?.[accIdx] || "").toString() : "",
      article: artIdx >= 0 ? (data[i]?.[artIdx] || "Оплата от клиента").toString() : "Оплата от клиента",
    });
  }
  return out;
}

export async function getStockMaterialNames(city?: string): Promise<Set<string>> {
  const rows = await getSheetDataById(442441889);
  const names = new Set<string>();
  if (rows.length < 2) return names;
  const sh = rows[0];
  const nIdx = findHeaderIdx(sh, "наименование");
  const cIdx = findHeaderIdx(sh, "город");
  const qIdx = findHeaderIdx(sh, "кол");
  if (nIdx < 0) return names;
  for (let i = 1; i < rows.length; i++) {
    const n = (rows[i]?.[nIdx] || "").toString().trim();
    if (!n) continue;
    if (city && cIdx >= 0) {
      const cv = (rows[i]?.[cIdx] || "").toString().trim();
      if (cv && cv !== city.trim()) continue;
    }
    if (qIdx >= 0) {
      const q = parseFloat((rows[i]?.[qIdx] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0;
      if (q <= 0) continue;
    }
    names.add(n);
  }
  return names;
}

async function deleteOperationsByOrderNum(orderNum: string) {
  const data = await getSheetData(SHEETS.operations);
  if (data.length < 2) return;
  const headers = data[0];
  const orderIdx = headers.indexOf("№ заявки");
  if (orderIdx < 0) return;
  const rowsToDelete: number[] = [];
  for (let i = 1; i < data.length; i++) {
    if ((data[i]?.[orderIdx] || "").toString().trim() === orderNum.toString().trim()) {
      rowsToDelete.push(i);
    }
  }
  if (rowsToDelete.length === 0) return;
  const requests = rowsToDelete
    .sort((a, b) => b - a)
    .map((r) => ({
      deleteDimension: {
        range: {
          sheetId: 59857916,
          dimension: "ROWS",
          startIndex: r,
          endIndex: r + 1,
        },
      },
    }));
  await sheetPost(`${basePath()}:batchUpdate`, { requests });
}

export async function updateOrder(orderNum: string, orderData: OrderData, status = "Новая") {
  const rowNum = await findOrderRowNumber(orderNum);
  if (!rowNum) throw new Error(`Заявка №${orderNum} не найдена в таблице`);
  const payload = await buildOrderPayload(orderData, orderNum, status);
  const existingData = await getSheetData(SHEETS.orders);
  const headers = existingData[0] || [];
  const existingRow = existingData[rowNum - 1] || [];
  const preserveCols = ["Дата начала", "Дата выполнения", "Уведомлено", "Создал заявку"];
  for (const colName of preserveCols) {
    const idx = headers.indexOf(colName);
    if (idx >= 0 && idx < payload.rowValues.length) {
      const existingVal = (existingRow[idx] || "").toString();
      if (existingVal) payload.rowValues[idx] = existingVal;
    }
  }
  const endCol = colLetter(payload.rowValues.length - 1);
  await updateRange(SHEETS.orders, `A${rowNum}:${endCol}${rowNum}`, [payload.rowValues]);
  await deleteOperationsByOrderNum(orderNum);
  const opSafeDate = normalizeDateField(orderData.date) || (orderData.date || "").toString().trim();
  // В колонку "Ответственный" в листе "Операции" пишем того, кто СЕЙЧАС
  // сохраняет отчёт по заявке (filledBy), а не исходного создателя.
  const opResponsible = cleanName((orderData as any).filledBy || orderData.createdBy);
  for (const op of orderData.operations || []) {
    if (!op.amount || parseFloat(op.amount) === 0) continue;
    await appendRow(SHEETS.operations, [
      "",
      normalizeDateField(op.date) || opSafeDate,
      dec2(op.amount),
      op.account || "",
      "Оплата от клиента",
      orderNum,
      opResponsible,
    ]);
  }
  // При правке заявки — синхронизируем имя/источник клиента в "СПР. Клиенты"
  if (orderData.phone) {
    await upsertClientByPhone(orderData.phone, orderData.clientName, orderData.source);
  }
  return {
    orderNum,
    totalWorks: payload.totalWorks,
    totalMaterialsDisc: payload.totalMaterialsDisc,
    finalTotal: payload.finalTotal,
    totalSalary: payload.totalSalary,
  };
}

export async function getOrdersByExecutionDate(date: string): Promise<Record<string, string>[]> {
  const rows = await getSheetRows(SHEETS.orders);
  return rows.filter(
    (o) => (o["Дата исполнения"] || "").trim() === date.trim() && o["№ заявки"]
  );
}

export async function loadOrderDraft(orderNum: string): Promise<{ draft: any; status: string } | null> {
  const data = await getSheetData(SHEETS.orders);
  if (data.length < 3) return null;
  const headers = data[0];
  const numIdx = headers.indexOf("№ заявки");
  const jsonIdx = headers.indexOf("json");
  const getIdx = (n: string) => headers.indexOf(n);

  for (let i = 2; i < data.length; i++) {
    if ((data[i]?.[numIdx] || "").toString().trim() !== orderNum.toString().trim()) continue;
    const row = data[i];
    const rawJson = (row[jsonIdx] || "").toString().trim();
    if (!rawJson) {
      throw new Error(`Заявка №${orderNum}: JSON-колонка пуста, редактирование недоступно`);
    }
    let parsed: any;
    try {
      parsed = JSON.parse(rawJson);
    } catch (e: any) {
      throw new Error(`Заявка №${orderNum}: JSON-колонка повреждена (${e.message})`);
    }
    const req = parsed.request?.[0] || {};
    const client = parsed.client?.[0] || {};

    const qtyOr1 = (v: string) => normalizeNumber(v) || "1";
    const rawDate = req["Дата исполнения"] || row[getIdx("Дата исполнения")] || row[getIdx("Дата заявки")] || "";
    const rawTime = req["Время исполнения"] || row[getIdx("Время исполнения")] || "";
    const dt = normalizeDateTimeField(rawDate);
    const draft = {
      phone: req["Телефон"] || row[getIdx("Телефон")] || "",
      clientName: client["Клиент"] || row[getIdx("Клиент")] || "",
      source: client["Источник"] || row[getIdx("Источник")] || "",
      address: req["Адрес"] || row[getIdx("Адрес")] || "",
      city: req["Город"] || row[getIdx("Город")] || "",
      responsible: req["Ответственный"] || row[getIdx("Ответственный")] || "",
      createdBy: req["Создал заявку"] || row[getIdx("Создал заявку")] || "",
      date: dt.date || normalizeDateField(rawDate),
      time: normalizeTimeField(rawTime) || dt.time,
      comment: req["Комментарий"] || row[getIdx("Комментарий")] || "",
      transport: req["Транспорт"] || row[getIdx("Транспорт")] || "",
      mileage: normalizeNumber(req["Километраж"] || row[getIdx("Километраж")] || ""),
      tripCost: normalizeNumber(req["Выезд сумма"] || row[getIdx("Выезд сумма")] || ""),
      surchargePercent: parseSurchargeToPercent(req["% наценки ручн"], row[getIdx("% наценки ручн")]),
      works: (parsed.works || []).map((w: any) => {
        const manual = w["Стоимость (ручн)"] != null && String(w["Стоимость (ручн)"]).trim() !== "";
        return {
          category: w["Категория работ"] || "",
          name: w["Название работы"] || "",
          quantity: qtyOr1(w["Кол-во"]),
          unit: w["Ед изм"] || "",
          price: normalizeNumber((manual ? w["Стоимость (ручн)"] : w["Стоимость"]) || "0"),
          executor: w["Сотрудник Должность"] || "Мастер",
          priceOverride: manual,
        };
      }),
      materials: (parsed.materials || []).map((m: any) => {
        const q = parseFloat(qtyOr1(m["Кол-во"])) || 1;
        const sumDisc = parseFloat((m["Сумма со скидкой"] || "0").toString().replace(/\s/g, "").replace(",", "."));
        const pwd = q > 0 ? normalizeNumber(sumDisc / q) : "0";
        const costRaw = normalizeNumber(m["Сумма за ед. со склада (ручн)"] || m["Себестоимость за ед"] || "");
        return {
          name: m["Наименование материала"] || "",
          unit: m["Ед изм"] || "",
          quantity: qtyOr1(m["Кол-во"]),
          price: normalizeNumber(m["Цена за ед (продажа)"] || m["Цена за ед (ручн)"] || "0"),
          priceWithDiscount: pwd,
          shop: m["Магазин"] || "",
          discount: normalizeDiscountToPercent(m["Скидка магазина"] || ""),
          cost: costRaw,
        };
      }),
      salary: (parsed.salary || []).flatMap((s: any) => {
        const entries: any[] = [];
        if (Array.isArray(s.rawEntries) && s.rawEntries.length > 0) {
          for (const r of s.rawEntries) {
            const e: any = {
              employee: r.employee || s["Сотрудник"] || "",
              role: r.role || s["Должность"] || s["Сотрудник Должность"] || "",
              amount: (r.amount || "0").toString().replace(/\s/g, "").replace(",", "."),
              isExecutor:
                r.isExecutor === "FALSE"
                  ? "FALSE"
                  : r.isExecutor === "TRUE"
                  ? "TRUE"
                  : "",
              type: r.type || "salary",
            };
            if (r.manual === true) e.manual = true;
            entries.push(e);
          }
          return entries;
        }
        const employee = s["Сотрудник"] || "";
        const role = s["Должность"] || s["Сотрудник Должность"] || "";
        const isExec =
          s["Исполнитель"] === "FALSE"
            ? "FALSE"
            : s["Исполнитель"] === "TRUE"
            ? "TRUE"
            : "";
        const zpManual = parseFloat((s["ЗП (ручн)"] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0;
        const zpTotal = parseFloat((s["ЗП"] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0;
        const zpAuto = Math.max(0, zpTotal - zpManual);
        const bonus = parseFloat((s["Премия"] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0;
        const penalty = Math.abs(parseFloat((s["Штраф"] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0);
        if (zpAuto > 0) entries.push({ employee, role, amount: String(zpAuto), isExecutor: isExec, type: "salary" });
        if (zpManual > 0) entries.push({ employee, role, amount: String(zpManual), isExecutor: isExec, type: "salary", manual: true });
        if (bonus > 0) entries.push({ employee, role, amount: String(bonus), isExecutor: isExec, type: "bonus" });
        if (penalty > 0) entries.push({ employee, role, amount: String(penalty), isExecutor: isExec, type: "penalty" });
        if (entries.length === 0) {
          const sum = parseFloat((s["Сумма"] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0;
          if (sum !== 0) entries.push({ employee, role, amount: String(Math.abs(sum)), isExecutor: isExec, type: sum < 0 ? "penalty" : "salary" });
        }
        return entries;
      }),
      operations: (parsed.operations || []).map((o: any) => ({
        date: normalizeDateField(o["Дата операции"] || ""),
        amount: normalizeNumber(o["Сумма"] || "0"),
        account: o["Счет"] || "",
        article: o["Статья"] || "Оплата от клиента",
      })),
    };

    try {
      const opsFromSheet = await getOperationsByOrderNum(orderNum);
      if (opsFromSheet.length > 0) {
        draft.operations = opsFromSheet;
      }
    } catch (e) {
      console.error("loadOrderDraft: failed to load operations from sheet", e);
    }

    return { draft, status: row[getIdx("Статус")] || "Новая" };
  }
  return null;
}

function formatNum(n: number): string {
  return n.toLocaleString("ru-RU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export async function getListsRaw(): Promise<string[][]> {
  return getSheetData(SHEETS.lists);
}

export async function getTransportRows(): Promise<Array<{transport: string; fix: string; rate: string}>> {
  const rows = await getSheetData(SHEETS.lists);
  if (rows.length < 2) return [];
  const headers = rows[0];
  const tIdx = headers.indexOf("Транспорт");
  const fIdx = headers.indexOf("Фикс по городу");
  const rIdx = headers.indexOf("Ставка руб/км");
  if (tIdx < 0) return [];
  const result: Array<{transport: string; fix: string; rate: string}> = [];
  for (let i = 1; i < rows.length; i++) {
    const t = rows[i]?.[tIdx];
    if (!t) continue;
    result.push({
      transport: t,
      fix: fIdx >= 0 ? (rows[i]?.[fIdx] || "0") : "0",
      rate: rIdx >= 0 ? (rows[i]?.[rIdx] || "0") : "0",
    });
  }
  return result;
}

function normalizeDiscountToPercent(raw: string): string {
  const s = (raw || "").toString().trim();
  if (!s) return "";
  if (s.includes("%")) {
    const n = parseFloat(s.replace("%", "").replace(",", "."));
    if (!isFinite(n) || n === 0) return "";
    return `${Math.round(n * 100) / 100}%`;
  }
  const n = parseFloat(s.replace(",", "."));
  if (!isFinite(n) || n === 0) return "";
  const pct = n <= 1 ? n * 100 : n;
  return `${Math.round(pct * 100) / 100}%`;
}

export async function getShopRows(): Promise<Array<{shop: string; discount: string}>> {
  const rows = await getSheetData(SHEETS.lists);
  if (rows.length < 2) return [];
  const headers = rows[0];
  const sIdx = headers.indexOf("Магазин");
  const dIdx = headers.indexOf("Скидка");
  if (sIdx < 0) return [];
  const result: Array<{shop: string; discount: string}> = [];
  for (let i = 1; i < rows.length; i++) {
    const s = rows[i]?.[sIdx];
    if (!s) continue;
    result.push({
      shop: s,
      discount: dIdx >= 0 ? normalizeDiscountToPercent(rows[i]?.[dIdx] || "") : "",
    });
  }
  return result;
}

export async function getWorkPercents(city?: string): Promise<Record<string, number>> {
  const rows = await getSheetDataById(772535357);
  if (rows.length < 2) return {};
  const headers = rows[0];
  const catIdx = headers.indexOf("Категория");
  const nameIdx = headers.indexOf("Название работы");
  const pctIdx = headers.indexOf("% мастеру");
  const cityIdx = headers.indexOf("Город");
  if (catIdx < 0 || nameIdx < 0 || pctIdx < 0) return {};

  const result: Record<string, number> = {};
  for (let i = 1; i < rows.length; i++) {
    const cat = rows[i]?.[catIdx] || "";
    const name = rows[i]?.[nameIdx] || "";
    const rowCity = cityIdx >= 0 ? (rows[i]?.[cityIdx] || "") : "";
    const pctRaw = rows[i]?.[pctIdx] || "";
    if (!cat && !name) continue;
    if (city && rowCity && rowCity !== city) continue;
    const pctStr = pctRaw.toString().replace("%", "").replace(",", ".").trim();
    if (pctStr === "") continue;
    const pct = parseFloat(pctStr);
    if (isNaN(pct) || pct < 0) continue;
    const key = `${cat}|||${name}`;
    result[key] = pct;
  }
  return result;
}

function findHeaderIdx(headers: string[], ...needles: string[]): number {
  const norm = (s: string) => (s || "").toString().toLowerCase().replace(/ё/g, "е").trim();
  for (let i = 0; i < headers.length; i++) {
    const h = norm(headers[i]);
    if (needles.every((n) => h.includes(norm(n)))) return i;
  }
  return -1;
}

function parseDateRu(s: string): number {
  if (!s) return 0;
  const t = s.trim().split(/[\s,]+/)[0];
  const parts = t.split(".");
  if (parts.length !== 3) return 0;
  const d = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10) - 1;
  const y = parseInt(parts[2], 10);
  if (isNaN(d) || isNaN(m) || isNaN(y)) return 0;
  return new Date(y, m, d).getTime();
}

interface PurchaseLot { date: number; qty: number; price: number; }

export async function computeWarehouseFifoCost(
  name: string,
  qty: number,
  city?: string,
): Promise<{ unitCost: number; totalCost: number; available: number }> {
  if (qty <= 0 || !name) return { unitCost: 0, totalCost: 0, available: 0 };
  const stockRows = await getSheetDataById(442441889);
  let currentStock = 0;
  if (stockRows.length >= 2) {
    const sh = stockRows[0];
    const nIdx = findHeaderIdx(sh, "наименование");
    const qIdx = findHeaderIdx(sh, "кол");
    const cIdx = findHeaderIdx(sh, "город");
    if (nIdx >= 0 && qIdx >= 0) {
      for (let i = 1; i < stockRows.length; i++) {
        const n = (stockRows[i]?.[nIdx] || "").toString().trim();
        if (n !== name.trim()) continue;
        if (city && cIdx >= 0) {
          const cv = (stockRows[i]?.[cIdx] || "").toString().trim();
          if (cv && cv !== city.trim()) continue;
        }
        currentStock += parseFloat((stockRows[i]?.[qIdx] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0;
      }
    }
  }

  const purRows = await getSheetDataById(132873536);
  const lots: PurchaseLot[] = [];
  if (purRows.length >= 2) {
    const ph = purRows[0];
    const nIdx = findHeaderIdx(ph, "наименование");
    const dIdx = findHeaderIdx(ph, "дата");
    const qIdx = findHeaderIdx(ph, "кол");
    const pIdx = findHeaderIdx(ph, "цена");
    const cIdx = findHeaderIdx(ph, "город");
    if (nIdx >= 0 && qIdx >= 0 && pIdx >= 0) {
      for (let i = 1; i < purRows.length; i++) {
        const n = (purRows[i]?.[nIdx] || "").toString().trim();
        if (n !== name.trim()) continue;
        if (city && cIdx >= 0) {
          const cv = (purRows[i]?.[cIdx] || "").toString().trim();
          if (cv && cv !== city.trim()) continue;
        }
        const lotQty = parseFloat((purRows[i]?.[qIdx] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0;
        const lotPrice = parseFloat((purRows[i]?.[pIdx] || "0").toString().replace(/\s/g, "").replace(",", ".")) || 0;
        const lotDate = dIdx >= 0 ? parseDateRu(purRows[i]?.[dIdx] || "") : 0;
        if (lotQty > 0) lots.push({ date: lotDate, qty: lotQty, price: lotPrice });
      }
    }
  }
  lots.sort((a, b) => a.date - b.date);

  const totalPurchased = lots.reduce((s, l) => s + l.qty, 0);
  let consumed = Math.max(0, totalPurchased - currentStock);
  const inStock: PurchaseLot[] = [];
  for (const lot of lots) {
    if (consumed >= lot.qty) {
      consumed -= lot.qty;
      continue;
    }
    inStock.push({ date: lot.date, qty: lot.qty - consumed, price: lot.price });
    consumed = 0;
  }
  const available = inStock.reduce((s, l) => s + l.qty, 0);

  let need = qty;
  let totalCost = 0;
  for (const lot of inStock) {
    if (need <= 0) break;
    const take = Math.min(need, lot.qty);
    totalCost += take * lot.price;
    need -= take;
  }
  if (need > 0 && lots.length > 0) {
    const lastPrice = lots[lots.length - 1].price;
    totalCost += need * lastPrice;
  }
  const unitCost = qty > 0 ? totalCost / qty : 0;
  return { unitCost, totalCost, available };
}

export async function getWarehouseCost(name: string, city?: string): Promise<number> {
  const rows = await getSheetDataById(442441889);
  if (rows.length < 2) return 0;
  const headers = rows[0];
  const findIdx = (target: string) => headers.findIndex((h) => (h || "").toString().trim().toLowerCase() === target);
  const nameIdx = findIdx("наименование материала") >= 0
    ? findIdx("наименование материала")
    : findIdx("наименование");
  const cityIdx = findIdx("город");
  // Приоритет: "Цена за ед. (посл. покупка)" → fallback "Цена за ед."
  let priceIdx = findIdx("цена за ед. (посл. покупка)");
  if (priceIdx < 0) priceIdx = findIdx("цена за ед.");
  if (nameIdx < 0 || priceIdx < 0) return 0;
  for (let i = 1; i < rows.length; i++) {
    const n = (rows[i]?.[nameIdx] || "").trim();
    if (n !== name.trim()) continue;
    if (city && cityIdx >= 0 && (rows[i]?.[cityIdx] || "").trim() !== city.trim()) continue;
    const raw = (rows[i]?.[priceIdx] || "0").toString().replace(/\s/g, "").replace(",", ".");
    const v = parseFloat(raw);
    if (!isNaN(v) && v > 0) return v;
  }
  return 0;
}

export async function getHiredPercent(employeeName: string): Promise<number> {
  const rows = await getSheetDataById(2119235591);
  if (rows.length < 2) return 0;
  const headers = rows[0];
  const nameIdx = headers.indexOf("Сотрудник");
  const pctIdx = headers.findIndex((h) => h && h.includes("%"));
  if (nameIdx < 0 || pctIdx < 0) return 0;

  for (let i = 1; i < rows.length; i++) {
    if ((rows[i]?.[nameIdx] || "").trim() === employeeName.trim()) {
      const raw = rows[i]?.[pctIdx] || "0";
      const pct = parseFloat(raw.replace("%", "").replace(",", "."));
      return isNaN(pct) ? 0 : pct;
    }
  }
  return 0;
}

export async function getProrabExpenseArticles(): Promise<string[]> {
  const rows = await getSheetDataById(1957017127);
  if (rows.length < 2) return [];
  const headers = rows[0];
  const aIdx = headers.indexOf("Статьи операций");
  const fIdx = headers.indexOf("Отобразить у прораба");
  if (aIdx < 0) return [];
  const result: string[] = [];
  for (let i = 1; i < rows.length; i++) {
    const article = (rows[i]?.[aIdx] || "").trim();
    if (!article) continue;
    if (fIdx < 0) { result.push(article); continue; }
    const flag = (rows[i]?.[fIdx] || "").toString().trim().toUpperCase();
    if (flag === "TRUE" || flag === "✓" || flag === "1" || flag === "ИСТИНА") {
      result.push(article);
    }
  }
  return result;
}

export async function appendOperationByHeader(record: Record<string, string>): Promise<void> {
  const data = await getSheetData(SHEETS.operations);
  if (!data.length) throw new Error("Лист операций пуст");
  const headers = data[0];
  const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").trim();
  const recMap = new Map<string, string>();
  for (const k of Object.keys(record)) recMap.set(norm(k), record[k]);
  const row = headers.map((h) => {
    const v = recMap.get(norm(h));
    return v != null ? String(v) : "";
  });
  await appendRow(SHEETS.operations, row);
}

async function getSheetDataById(sheetId: number): Promise<string[][]> {

  const meta = await getSheetMeta();
  const sheetsList = meta.sheets || [];
  const sheet = sheetsList.find((s: any) => s.properties && s.properties.sheetId === sheetId);
  if (!sheet || !sheet.properties || !sheet.properties.title) {
    return [];
  }
  const title: string = sheet.properties.title;
  return getSheetData(title);
}

export async function getUserByTgId(tgId: string) {
  const rows = await getSheetRows(SHEETS.users);
  return rows.find((r) => r["ТГ ID"] === tgId);
}

export { SHEETS, SPREADSHEET_ID };
