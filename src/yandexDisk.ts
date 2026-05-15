const TOKEN = process.env.YANDEX_DISK_TOKEN;
const API = "https://cloud-api.yandex.net/v1/disk";

export const yandexEnabled = !!TOKEN;

if (!TOKEN) {
  console.warn("⚠️  YANDEX_DISK_TOKEN не задан — загрузка чеков отключена");
}

function authHeaders() {
  return { Authorization: `OAuth ${TOKEN}` };
}

function sanitizePathSegment(seg: string): string {
  return (seg || "")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200) || "folder";
}

async function ensureFolder(path: string): Promise<void> {
  // path like /CNTRL Чеки/2026-04-22 заявка 123
  const parts = path.split("/").filter(Boolean).map(sanitizePathSegment);
  let cur = "";
  for (const p of parts) {
    cur += "/" + p;
    const url = `${API}/resources?path=${encodeURIComponent(cur)}`;
    const res = await fetch(url, { method: "PUT", headers: authHeaders() });
    if (res.status !== 201 && res.status !== 409) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Yandex.Disk mkdir ${cur} failed: ${res.status} ${txt}`);
    }
  }
}

function sanitizeFolderPath(folderPath: string): string {
  const parts = folderPath.split("/").filter(Boolean).map(sanitizePathSegment);
  return "/" + parts.join("/");
}

export async function uploadReceipt(
  buffer: Buffer,
  filename: string,
  folderPath: string,
  contentType = "application/octet-stream",
): Promise<{ path: string; publicUrl?: string }> {
  if (!TOKEN) throw new Error("YANDEX_DISK_TOKEN не настроен");
  const safeFolder = sanitizeFolderPath(folderPath);
  await ensureFolder(safeFolder);
  const safeFile = sanitizeFilename(filename);
  const fullPath = `${safeFolder}/${safeFile}`;

  // 1) Get upload href
  const upUrl = `${API}/resources/upload?path=${encodeURIComponent(fullPath)}&overwrite=true`;
  const upRes = await fetch(upUrl, { headers: authHeaders() });
  if (!upRes.ok) {
    const txt = await upRes.text().catch(() => "");
    throw new Error(`Yandex.Disk upload-link failed: ${upRes.status} ${txt}`);
  }
  const upJson: any = await upRes.json();
  const href: string = upJson.href;

  // 2) PUT the file
  const putRes = await fetch(href, {
    method: "PUT",
    body: buffer,
    headers: { "Content-Type": contentType },
  });
  if (putRes.status !== 201 && putRes.status !== 202 && putRes.status !== 200) {
    const txt = await putRes.text().catch(() => "");
    throw new Error(`Yandex.Disk PUT failed: ${putRes.status} ${txt}`);
  }

  // 3) Try to publish & get public URL (best-effort, не критично)
  let publicUrl: string | undefined;
  try {
    const pubRes = await fetch(
      `${API}/resources/publish?path=${encodeURIComponent(fullPath)}`,
      { method: "PUT", headers: authHeaders() },
    );
    if (pubRes.ok) {
      const meta = await fetch(
        `${API}/resources?path=${encodeURIComponent(fullPath)}&fields=public_url`,
        { headers: authHeaders() },
      );
      if (meta.ok) {
        const j: any = await meta.json();
        publicUrl = j.public_url;
      }
    }
  } catch {}

  return { path: fullPath, publicUrl };
}

export function sanitizeFilename(s: string): string {
  return (s || "file")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 80);
}
