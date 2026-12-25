import type { ImageContent, TextContent, UserMessage } from "@earendil-works/pi-ai";

export type PiUserInput = UserMessage["content"];
export type PiImageContent = ImageContent;
export type PiTextContent = TextContent;
export type RequestImage = { data: string; mimeType: string };

const maxImageBytes = 6 * 1024 * 1024;
const imageTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export function createPiInput(question: string, images: unknown): { question: string; content: PiUserInput } | undefined {
  const text = question.trim();
  if (images !== undefined && !Array.isArray(images)) return undefined;
  if (!Array.isArray(images) || images.length === 0) {
    return text ? { question: text, content: text } : undefined;
  }
  if (images.length > 4) return undefined;
  const blocks = images.map((value): ImageContent | undefined => {
    if (!isRecord(value) || typeof value.data !== "string" || typeof value.mimeType !== "string") return;
    if (!imageTypes.has(value.mimeType) || !isBase64(value.data)) return;
    if (Buffer.byteLength(value.data, "base64") > maxImageBytes) return;
    return { type: "image", data: value.data, mimeType: value.mimeType };
  });
  if (blocks.some((value) => !value)) return undefined;
  const content = [...(text ? [{ type: "text", text } satisfies TextContent] : []), ...blocks] as [TextContent | ImageContent, ...(TextContent | ImageContent)[]];
  return { question: text || "图片", content };
}

export function serializePiInput(input: PiUserInput | undefined) {
  return input === undefined ? null : JSON.stringify(input);
}

export function parsePiInput(value: string | null | undefined): PiUserInput | undefined {
  if (!value) return;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "string") return parsed.trim() ? parsed : undefined;
    if (!Array.isArray(parsed) || !parsed.length) return;
    const content = parsed.flatMap((item): (TextContent | ImageContent)[] => {
      if (!isRecord(item) || typeof item.type !== "string") return [];
      if (item.type === "text" && typeof item.text === "string" && item.text) return [{ type: "text", text: item.text }];
      if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string" &&
        imageTypes.has(item.mimeType) && isBase64(item.data) && Buffer.byteLength(item.data, "base64") <= maxImageBytes) {
        return [{ type: "image", data: item.data, mimeType: item.mimeType }];
      }
      return [];
    });
    return content.length === parsed.length ? content as [TextContent | ImageContent, ...(TextContent | ImageContent)[]] : undefined;
  } catch {
    return;
  }
}

export function inputText(input: PiUserInput | undefined, fallback = "图片") {
  if (typeof input === "string") return input;
  const text = input?.filter((item) => item.type === "text").map((item) => item.text).join("\n").trim();
  return text || fallback;
}

export function samePiInput(left: PiUserInput | undefined, right: PiUserInput | undefined) {
  return serializePiInput(left) === serializePiInput(right);
}

function isBase64(value: string) {
  return value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
