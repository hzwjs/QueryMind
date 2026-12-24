import type { KnowledgeChange, KnowledgeDetail, KnowledgeSummary } from "../../server/knowledgeTypes.ts";

const root = "/api/mvp/knowledge";

export class KnowledgeRequestError extends Error {
  constructor(readonly status: number) {
    super(status === 409 ? "条目已有新版本。请加载当前版本核对后再提交。"
      : status === 403 || status === 404 ? "这份知识或依据已无法访问。"
      : status === 413 ? "本次新增的内容过长。可保留原文，缩短新增正文或纠正说明后再保存。"
      : "知识工作区暂时无法连接。请重试。");
  }
}

export function createKnowledgeClient(fetcher: typeof fetch = (...args) => fetch(...args)) {
  async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const response = await fetcher(root + path, { credentials: "same-origin", cache: "no-store", ...options });
    options.signal?.throwIfAborted();
    if (!response.ok) throw new KnowledgeRequestError(response.status);
    const value = await response.json() as T;
    options.signal?.throwIfAborted();
    return value;
  }

  function itemPath(id: string) {
    if (!/^[\w-]+$/.test(id)) throw new KnowledgeRequestError(404);
    return "/" + encodeURIComponent(id);
  }

  return {
    list(query: string, signal?: AbortSignal) {
      const params = new URLSearchParams();
      if (query.trim()) params.set("q", query.trim());
      return request<{ items: KnowledgeSummary[] }>(params.size ? "?" + params : "", { signal });
    },
    detail(id: string, version?: number, signal?: AbortSignal) {
      return request<KnowledgeDetail>(itemPath(id) + (version === undefined ? "" : "?version=" + version), { signal });
    },
    source(id: string, version: number, index: number, signal?: AbortSignal) {
      return request<{ text: string }>(itemPath(id) + "/versions/" + version + "/sources/" + index, { signal });
    },
    change(id: string, update: KnowledgeChange) {
      return request<{ ok: true }>(itemPath(id), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(update),
      });
    },
  };
}

export const knowledgeClient = createKnowledgeClient();
