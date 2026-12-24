import type { LearningAction, LearningDetail, LearningItem } from "../../server/learningTypes.ts";
import { isSessionRef } from "./queryRecovery.ts";

export class LearningRequestError extends Error {
  constructor(readonly status: number) {
    super(status === 403 || status === 404 ? "这条学习记录或依据已无法访问。" : "学习记录暂时无法连接。请重试。");
  }
}

export function createLearningClient(fetcher: typeof fetch = (...args) => fetch(...args)) {
  async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const response = await fetcher("/api/mvp/learning" + path, {
      credentials: "same-origin", cache: "no-store", ...options,
    });
    options.signal?.throwIfAborted();
    if (!response.ok) throw new LearningRequestError(response.status);
    const data = await response.json() as T;
    options.signal?.throwIfAborted();
    return data;
  }

  function itemPath(id: string) {
    if (!isSessionRef(id)) throw new LearningRequestError(404);
    return "/" + id;
  }

  return {
    list: (signal?: AbortSignal) => request<{ items: LearningItem[] }>("", { signal }),
    detail: (id: string, signal?: AbortSignal) => request<LearningDetail>(itemPath(id), { signal }),
    source(id: string, index: number, signal?: AbortSignal) {
      if (!Number.isSafeInteger(index) || index < 1) throw new LearningRequestError(404);
      return request<{ text: string }>(itemPath(id) + "/sources/" + index, { signal });
    },
    control(id: string, action: LearningAction, signal?: AbortSignal) {
      return request<LearningItem>(itemPath(id), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }), signal,
      });
    },
  };
}

export const learningClient = createLearningClient();
