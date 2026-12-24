export type DraftText = { text: string; fresh: boolean; revision?: true };
export type Draft = DraftText & { original?: DraftText };
export const blankDraft: Draft = { text: "", fresh: false };
export type SessionMode = "enterprise" | undefined;

export type ReadingPosition = { top?: number; ref?: string; offset?: number };
type TabRecord = { ref?: string; draft: Draft; position?: ReadingPosition; fork?: true; mode?: SessionMode; pinned?: true };
type RecoveryNotice = "unavailable" | "draft-unavailable" | "draft-too-long";
const storageKey = "querymind.tab.v1";
const emptyTab: TabRecord = { draft: blankDraft };
const maxDraftLength = 65_536;
const refPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Storage holds tab metadata and unsent drafts. The current record
// stays at the top level so a tab from the single-conversation UI can be resumed.
export function createTabRecovery() {
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const initial = navigation?.type === "reload" ? readTab() : [];
  const sessions = (initial.length ? initial : [emptyTab]).map(createSession);
  let active = sessions[0];

  function persist(): RecoveryNotice | undefined {
    const others = sessions.filter((item) => item !== active).map((item) => item.saved).filter(hasContent);
    const current = active.saved;
    if (!others.length && !hasContent(current)) return clearSavedTab() ? undefined : "unavailable";
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(others.length ? { ...current, others } : current));
    } catch {
      // Never leave the former active conversation in storage on a failed switch.
      clearSavedTab();
      const refs = others.filter((item) => item.ref).map(({ ref, fork, mode }) => ({ ref, fork, mode }));
      if (current.ref || current.mode || refs.length) {
        try {
          sessionStorage.setItem(storageKey, JSON.stringify({
            ref: current.ref, fork: current.fork, mode: current.mode, others: refs.length ? refs : undefined,
          }));
          return "draft-unavailable";
        } catch { /* Tab storage is unavailable or full. */ }
      }
      return "unavailable";
    }
  }

  function createSession(initial: TabRecord) {
    let current = initial;
    let saved = { ...initial, draft: safeDraft(initial.draft) };
    let randomUnavailable = typeof globalThis.crypto?.randomUUID !== "function" &&
      typeof globalThis.crypto?.getRandomValues !== "function";

    function write(next: TabRecord): RecoveryNotice | undefined {
      current = next;
      const draft = safeDraft(next.draft);
      saved = { ...next, draft };
      const notice = persist();
      if (notice || randomUnavailable) return notice ?? "unavailable";
      if (draft.text !== next.draft.text || draft.original?.text !== next.draft.original?.text) return "draft-too-long";
    }

    return {
      initial,
      get current() { return current; },
      get saved() { return saved; },
      newRef() {
        const ref = newRecoveryRef();
        randomUnavailable = !ref;
        return ref;
      },
      begin(ref: string | undefined, keepDraft: boolean) {
        const previousRef = current.ref, fork = current.fork;
        write({ draft: keepDraft ? current.draft : blankDraft, ref, position: current.position, mode: current.mode, pinned: current.pinned });
        // A rejected input has no server-side entry to pin or delete.
        return () => write({ ...current, ref: previousRef, fork });
      },
      forgetRef() {
        write({ ...emptyTab, draft: current.draft, mode: current.mode });
      },
      setMode(mode: SessionMode) {
        if (current.mode !== mode) write({ ...current, mode });
      },
      setPinned(pinned: boolean) {
        if (Boolean(current.pinned) !== pinned) write({ ...current, pinned: pinned || undefined });
      },
      saveDraft(draft: Draft) {
        return write({ ...current, draft });
      },
      savePosition(position: ReadingPosition) {
        const { top, ref, offset } = position;
        if (current.position?.top === top && current.position?.ref === ref && current.position?.offset === offset) return;
        write({ ...current, position: { top, ref, offset } });
      },
    };
  }

  return {
    sessions,
    get active() { return active; },
    add({ draft = blankDraft, ref, fork, mode, pinned }: Partial<TabRecord> = {}) {
      const session = createSession({ draft, ref, fork, mode, pinned });
      sessions.push(session);
      return session;
    },
    remove(session: typeof active, next: typeof active) {
      sessions.splice(sessions.indexOf(session), 1);
      active = next;
      persist();
    },
    select(session: typeof active) {
      active = session;
      persist();
    },
  };
}

function hasContent(record: TabRecord) {
  return Boolean(record.ref || record.mode || record.pinned || record.draft.text || record.draft.original?.text);
}

function newRecoveryRef() {
  const crypto = globalThis.crypto;
  try {
    if (crypto?.randomUUID) return crypto.randomUUID();
  } catch { /* Try the random source available on HTTP origins. */ }
  try {
    const bytes = crypto?.getRandomValues(new Uint8Array(16));
    if (!bytes) return;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch { return; }
}

function clearSavedTab() {
  try {
    sessionStorage.removeItem(storageKey);
    return true;
  } catch { return false; }
}

function readTab(): TabRecord[] {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return [];
    const records = [value, ...(Array.isArray(value.others) ? value.others : [])];
    const refs = new Set<string>();
    const result: TabRecord[] = [];
    for (const entry of records) {
      if (!isRecord(entry)) continue;
      const ref = isSessionRef(entry.ref) ? entry.ref : undefined;
      const fork = ref && entry.fork === true ? true as const : undefined;
      const key = ref && `${ref}:${fork ? "fork" : "session"}`;
      if (key && refs.has(key)) continue;
      if (key) refs.add(key);
      const draft = safeDraft(entry.draft);
      // Upgrade a saved unsent reply to a normal draft. Keep either draft available for undo.
      const reply = safeDraft(entry.reply);
      const fallback = draft.text ? draft : draft.original;
      const mode = entry.mode === "enterprise" ? "enterprise" as const : undefined;
      const pinned = entry.pinned === true ? true as const : undefined;
      const record = { ref, fork, mode, pinned, position: readPosition(entry.position), draft: reply.text && (entry.replyEditor === true || !draft.text)
        ? { text: reply.text, fresh: false, original: fallback }
        : { ...draft, original: draft.original ?? (reply.text ? { text: reply.text, fresh: false } : undefined) } };
      if (!result.length || hasContent(record)) result.push(record);
    }
    return result;
  } catch { return []; }
}

export function isSessionRef(value: unknown): value is string {
  return typeof value === "string" && refPattern.test(value);
}

function readPosition(value: unknown): ReadingPosition | undefined {
  if (!isRecord(value) || typeof value.top !== "number" || !Number.isFinite(value.top) || value.top < 0) return;
  if (isSessionRef(value.ref) && typeof value.offset === "number" && Number.isFinite(value.offset)) {
    return { top: value.top, ref: value.ref, offset: value.offset };
  }
  return { top: value.top };
}

function safeDraft(value: unknown): Draft {
  if (!isRecord(value) || typeof value.text !== "string" || value.text.length > maxDraftLength) return blankDraft;
  const original = isRecord(value.original) && typeof value.original.text === "string" && value.original.text.length <= maxDraftLength
    ? draftText(value.original, value.original.text) : undefined;
  return { ...draftText(value, value.text), original };
}

function draftText(value: Record<string, unknown>, text: string): DraftText {
  const fresh = value.fresh === true;
  return { text, fresh, ...(fresh && value.revision === true ? { revision: true as const } : {}) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
