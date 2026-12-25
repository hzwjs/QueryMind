export type ImageAttachment = {
  id: string;
  kind: "image";
  name: string;
  mimeType: string;
  data: string;
};

export type TextAttachment = {
  id: string;
  kind: "text";
  name: string;
  text: string;
};

export type ComposerAttachment = ImageAttachment | TextAttachment;
export type QueryImage = { data: string; mimeType: string; name?: string };

const textExtensions = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "js", "jsx", "ts", "tsx", "css", "html", "xml",
  "yaml", "yml", "sql", "log", "toml", "ini", "conf", "sh", "py", "java", "go", "rs", "c", "cpp", "h",
]);
const maxTextBytes = 2 * 1024 * 1024;
const maxImageBytes = 6 * 1024 * 1024;
const imageTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

function extension(name: string) {
  const index = name.lastIndexOf(".");
  return index < 0 ? "" : name.slice(index + 1).toLowerCase();
}

function isTextFile(file: File) {
  return file.type.startsWith("text/") || file.type === "application/json" || file.type === "application/xml" ||
    file.type === "application/javascript" || textExtensions.has(extension(file.name));
}

function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function attachmentId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function readAttachment(file: File): Promise<ComposerAttachment> {
  if (file.type.startsWith("image/")) {
    if (!imageTypes.has(file.type)) throw new Error(`图片“${file.name || "未命名"}”格式不受支持。请使用 JPEG、PNG、GIF 或 WebP。`);
    if (file.size > maxImageBytes) throw new Error(`图片“${file.name || "未命名"}”超过 6 MB。`);
    const mimeType = file.type || "image/png";
    return { id: attachmentId(), kind: "image", name: file.name || "图片", mimeType, data: toBase64(await file.arrayBuffer()) };
  }
  if (!isTextFile(file)) throw new Error(`文件“${file.name || "未命名"}”不是 Pi 可读的图片或文本文件。`);
  if (file.size > maxTextBytes) throw new Error(`文件“${file.name || "未命名"}”超过 2 MB。`);
  return { id: attachmentId(), kind: "text", name: file.name || "文本文件", text: await file.text() };
}

export async function readAttachments(files: readonly File[]) {
  const items: ComposerAttachment[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      items.push(await readAttachment(file));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "无法读取附件。" );
    }
  }
  return { items, errors };
}

export function attachmentQuestion(text: string, attachments: readonly ComposerAttachment[]) {
  const body = text.trim();
  const textFiles = attachments.filter((item): item is TextAttachment => item.kind === "text");
  const files = textFiles.map((item) => `\n\n[附件：${item.name}]\n\`\`\`\n${item.text}\n\`\`\``).join("");
  return `${body}${files}`.trim() || "图片";
}

export function imagePayload(attachments: readonly ComposerAttachment[]): QueryImage[] {
  return attachments.filter((item): item is ImageAttachment => item.kind === "image")
    .map(({ data, mimeType, name }) => ({ data, mimeType, name }));
}

export function imagesFromContent(content: unknown): QueryImage[] {
  if (!Array.isArray(content)) return [];
  return content.filter((item): item is { type: "image"; data: string; mimeType: string } =>
    typeof item === "object" && item !== null && (item as Record<string, unknown>).type === "image" &&
    typeof (item as Record<string, unknown>).data === "string" && typeof (item as Record<string, unknown>).mimeType === "string")
    .map(({ data, mimeType }) => ({ data, mimeType }));
}
