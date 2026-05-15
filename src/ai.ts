import OpenAI from "openai";
import { toFile } from "openai/uploads";

const apiKey =
  process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
const baseURL = process.env.AI_INTEGRATIONS_OPENAI_BASE_URL;

if (!apiKey) {
  console.warn(
    "⚠️  Нет ключа OpenAI (OPENAI_API_KEY) — голосовой ввод отключён",
  );
}

const openai = new OpenAI({
  ...(baseURL ? { baseURL } : {}),
  apiKey: apiKey || "missing",
});

export async function transcribeVoice(buffer: Buffer, filename = "voice.ogg"): Promise<string> {
  const file = await toFile(buffer, filename, { type: "audio/ogg" });
  const res = await openai.audio.transcriptions.create({
    file,
    model: "gpt-4o-mini-transcribe",
    language: "ru",
    response_format: "json",
  });
  return (res as any).text || "";
}

export interface RawAiOrder {
  phone: string;
  clientName: string;
  city: string;
  address: string;
  comment: string;
}

export async function extractOrderDraft(
  transcript: string,
  ctxLists: {
    cities: string[];
    today: string;
  },
): Promise<RawAiOrder> {
  const sysPrompt = `Ты помощник для создания заявок по голосовому сообщению. Извлеки из текста только базовые поля клиента.
ОТВЕЧАЙ ТОЛЬКО JSON по схеме (никаких пояснений).

Сегодняшняя дата: ${ctxLists.today}.

Поля:
- phone: телефон клиента в формате 8XXXXXXXXXX (только цифры, начинается с 8, всего 11 цифр). Если упомянут — нормализуй в этот формат. Иначе "".
- clientName: ФИО или имя клиента. Иначе "".
- city: город — выбрать из списка [${ctxLists.cities.join(", ")}], если совпало. Иначе "".
- address: полный адрес объекта (улица, дом, квартира). Иначе "".
- comment: краткое описание задачи / пожелания клиента. Иначе "".

НЕ выдумывай данные. Если поле не упомянуто — верни пустую строку.`;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    max_completion_tokens: 1024,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: sysPrompt },
      { role: "user", content: `Голосовая заявка:\n"""${transcript}"""` },
    ],
  });
  const raw = completion.choices[0]?.message?.content || "{}";
  let parsed: any = {};
  try { parsed = JSON.parse(raw); } catch { parsed = {}; }

  const normalizePhone = (p: string): string => {
    const digits = (p || "").replace(/\D/g, "");
    if (!digits) return "";
    const tail = digits.length > 10 ? digits.slice(-10) : digits;
    return tail.length === 10 ? `8${tail}` : digits;
  };

  return {
    phone: normalizePhone(String(parsed.phone || "")),
    clientName: String(parsed.clientName || ""),
    city: String(parsed.city || ""),
    address: String(parsed.address || ""),
    comment: String(parsed.comment || ""),
  };
}

export const aiEnabled = !!apiKey;
