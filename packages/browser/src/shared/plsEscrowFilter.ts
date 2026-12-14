import {
  ESCROW_LIMITS,
  checkStatusCard,
  parseEscrowFrame,
  scanCommonMarkFences,
  statusCardText,
  utf8Encode,
  type StatusCard,
} from "@ghostly/core";

const ESCROW_ID_RE = /^esc_[a-z0-9]{8,48}$/;
const ESCROW_ID_WORDS_RE = /\besc_[a-z0-9]{8,48}\b/g;
const PLS_GENERATED_SUMMARY_RE = /^(?:🔒|🤝|✍️|🔑|📝|⛓️|✅|⚖️|⏱️|🚫|⚠️)\s/u;
const URL_RE = /https?:\/\//i;
const MAX_PROTOCOL_TEXT_BYTES = ESCROW_LIMITS.maxFrameBytes * 2;
const MAX_OUTSIDE_LINE_CHARS = 240;

interface ParsedEscrowFences {
  validEscrowFences: number;
  escrowIds: string[];
  firstOp?: string;
  outsideLines: string[];
}

type FenceCheck = { ok: true; id: string; op: string } | { ok: false };

// A `pls-escrow` fence's check, by its body: the frame's signatures are verified once, not at every chat open, row
// redraw or unread count (2-3 ms a proposal). The check reads the clock at no earlier than the frame's own `ts`, so
// its answer depends on the body alone. Bounded by entries and by the characters kept.
const MAX_CACHED_FRAMES = 4096;
const MAX_CACHED_CHARS = 4_000_000;
const frameChecks = new Map<string, FenceCheck>();
let cachedChars = 0;

function cachedFrameCheck(rawBody: string, refNow: number): FenceCheck {
  const hit = frameChecks.get(rawBody);
  if (hit) return hit;
  const checked = checkFrameBody(rawBody, refNow);
  frameChecks.set(rawBody, checked);
  cachedChars += rawBody.length;
  while (frameChecks.size > MAX_CACHED_FRAMES || cachedChars > MAX_CACHED_CHARS) {
    const oldest = frameChecks.keys().next().value as string;
    frameChecks.delete(oldest);
    cachedChars -= oldest.length;
  }
  return checked;
}

function checkFrameBody(rawBody: string, refNow: number): FenceCheck {
  let parsedTs = 0;
  try {
    const cand = JSON.parse(rawBody) as { ts?: unknown } | null;
    if (
      cand &&
      typeof cand === "object" &&
      typeof cand.ts === "number" &&
      Number.isSafeInteger(cand.ts) &&
      cand.ts > 0
    ) {
      parsedTs = cand.ts;
    }
  } catch {
    return { ok: false };
  }
  const effectiveNow = Math.max(refNow, parsedTs);
  // Allow Mainnet wire frames in timeline filtering so incoming proposals never leak raw JSON bubbles when Beta is off.
  const frameRes = parseEscrowFrame(rawBody, effectiveNow, { allowMainnet: true });
  if (!frameRes.ok) return { ok: false };
  return { ok: true, id: frameRes.frame.id, op: frameRes.frame.op };
}

function validateFenceBody(
  tag: "pls-escrow" | "pls-escrow-card",
  rawBody: string,
  refNow: number,
): FenceCheck {
  if (tag === "pls-escrow") return cachedFrameCheck(rawBody, refNow);

  try {
    const parsed: unknown = JSON.parse(rawBody);
    const res = checkStatusCard(parsed, refNow);
    if ("card" in res && res.card.kind === "escrow" && ESCROW_ID_RE.test(res.card.id)) {
      return { ok: true, id: res.card.id, op: "escrow.card" };
    }
  } catch {
    // Malformed JSON in pls-escrow-card fence.
  }
  return { ok: false };
}

const ESCROW_FENCE_INFOS = ["pls-escrow", "pls-escrow-card"] as const;

function parsePlsEscrowFences(text: string, refNow: number): ParsedEscrowFences | null {
  // Core's one fence scan, the same the engine and PLS Escrow Studio read messages with.
  const scan = scanCommonMarkFences(text, ESCROW_FENCE_INFOS);
  if (scan.unclosed) return null;
  const escrowIds: string[] = [];
  let validEscrowFences = 0;
  let firstOp: string | undefined;

  for (const block of scan.blocks) {
    const checked = validateFenceBody(
      block.info as (typeof ESCROW_FENCE_INFOS)[number],
      block.bodyLines.join("\n").trim(),
      refNow,
    );
    if (!checked.ok) return null;
    validEscrowFences++;
    escrowIds.push(checked.id);
    firstOp ??= checked.op;
  }

  const outsideLines = scan.outsideLines.map((line) => line.trim()).filter((line) => line.length > 0);
  return { validEscrowFences, escrowIds, firstOp, outsideLines };
}

export interface PlsEscrowCandidateMessage {
  text: string;
  timestamp?: number;
  escrowProtocol?: boolean;
  edit?: { seq?: number; history?: readonly unknown[] };
  card?: { kind?: string; id?: string };
  file?: unknown;
  paymentId?: unknown;
  event?: unknown;
  systemEvent?: unknown;
  callEvent?: unknown;
}

/**
 * Structural envelope check for pure WISP 208 (`pls-escrow/1`) protocol messages.
 * Rejects messages carrying files, payments, system/call events, URLs, `@` mentions,
 * human prose (any text outside the fences but the one summary line a client generates for them),
 * or edits of previously visible messages (`edit` on fence rows or non-empty `edit.history` on cards).
 */
export function isPurePlsEscrowEnvelope(message: PlsEscrowCandidateMessage): boolean {
  if (
    message.event ||
    message.systemEvent ||
    message.callEvent ||
    message.file ||
    message.paymentId
  ) {
    return false;
  }

  const refNow = Math.max(
    Date.now(),
    typeof message.timestamp === "number" && Number.isSafeInteger(message.timestamp)
      ? message.timestamp
      : 0,
  );

  if (message.card?.kind === "escrow") {
    if ((message.edit?.history?.length ?? 0) > 0) return false;
    const cardId = message.card.id;
    if (typeof cardId !== "string" || !ESCROW_ID_RE.test(cardId)) return false;
    const rawText = typeof message.text === "string" ? message.text : "";
    if (!rawText.trim()) return true;
    if (rawText === `⚠️ Address verification failed: do not fund (${cardId})`) {
      return true;
    }
    const checked = checkStatusCard(message.card, refNow);
    return "card" in checked && rawText === statusCardText(checked.card as StatusCard);
  }

  if (message.edit !== undefined) return false;
  if (typeof message.text !== "string" || !message.text.includes("```pls-escrow")) {
    return false;
  }
  if (utf8Encode(message.text).length > MAX_PROTOCOL_TEXT_BYTES) return false;

  const parsed = parsePlsEscrowFences(message.text, refNow);
  if (!parsed || parsed.validEscrowFences === 0 || parsed.escrowIds.length === 0) {
    return false;
  }

  const { outsideLines, escrowIds } = parsed;
  if (outsideLines.length === 0) return true;
  // Outside the fences only the one summary line a client writes with the frame (`formatPlsEscrowBlock` here,
  // `format_frame_message` in pls-agent): a mark, then words naming the fence's escrow. Nothing writes more lines, so
  // a second line (a `[escrow esc_…]` head with `terms:` or `state:` lines included) is the sender's own text and shows.
  // Lines arrive trimmed and without `\r`, the only things the generator's output may vary in on the way.
  return outsideLines.length === 1 && isGeneratedSummaryLine(outsideLines[0]!, escrowIds);
}

/** One summary line as Ghostly or pls-agent writes it before a ```` ```pls-escrow ```` fence, naming only its escrows. */
function isGeneratedSummaryLine(line: string, fenceEscrowIds: readonly string[]): boolean {
  if (line.length > MAX_OUTSIDE_LINE_CHARS || URL_RE.test(line) || line.includes("@")) return false;
  if (!PLS_GENERATED_SUMMARY_RE.test(line)) return false;
  const named = line.match(ESCROW_ID_WORDS_RE) ?? [];
  return named.length > 0 && named.every((id) => fenceEscrowIds.includes(id));
}

/**
 * Shared predicate across timeline (`Chat`, `GroupChat`, `MessageBubble`), sidebar preview (`ChatRow`),
 * audio chimes (`attention.ts`), and unread counters (`storage.ts`, `groups.ts`, `community.ts`, `db.ts`):
 * returns `true` ONLY when `message` has pure WISP 208 envelope shape AND was emitted or accepted by `EscrowOps`
 * (`message.escrowProtocol === true`, or an unedited `card.kind === "escrow"` row belonging to `ingestedEscrowIds`).
 */
export function isHiddenPlsEscrowProtocolMessage(
  message: PlsEscrowCandidateMessage,
  ingestedEscrowIds?: ReadonlySet<string> | null,
): boolean {
  if (!isPurePlsEscrowEnvelope(message)) return false;
  if (message.escrowProtocol === true) return true;
  if (message.escrowProtocol === false) return false;
  if (message.card?.kind === "escrow" && typeof message.card.id === "string") {
    return Boolean(ingestedEscrowIds?.has(message.card.id));
  }
  return false;
}

/** The stored fields `carriesEscrowBlock` reads. */
export interface EscrowBlockCandidate {
  text?: unknown;
  card?: { kind?: string } | null;
}

/**
 * Bumped whenever `carriesEscrowBlock` changes which rows it accepts: a message store that keeps an index of those rows
 * (`StoragePort.getEscrowBlockMessages`) stamps it with this version and rebuilds the index from its rows when the
 * stamp differs.
 */
export const ESCROW_BLOCK_INDEX_VERSION = 1;

/**
 * Whether a stored row carries something the escrow engine reads when it goes through history again
 * (`EscrowOps.onStoredMessage`): a ```` ```pls-escrow ````, ```` ```pls-escrow-card ```` or ```` ```pls-market ```` block in
 * its text, or an escrow status card. The engine's history read and the stores' escrow index both decide with this one
 * test, so the index holds exactly the rows a whole-history read would act on (owner approval presses, plain replies,
 * are found through the reply index instead).
 */
export function carriesEscrowBlock(message: EscrowBlockCandidate): boolean {
  const text = message.text;
  if (typeof text === "string" && (text.includes("```pls-escrow") || text.includes("```pls-market"))) return true;
  return message.card?.kind === "escrow";
}

/** Localized 1-line summary for sidebar previews when the newest row is an accepted WISP 208 protocol message. */
export function plsEscrowPreviewLine(
  input: string | (Omit<PlsEscrowCandidateMessage, "text"> & { text?: string | null }),
  localizedLabel = "🔒 Taproot Escrow",
  ingestedEscrowIds?: ReadonlySet<string> | null,
): string | undefined {
  if (typeof input === "string" || typeof input.text !== "string") {
    return undefined;
  }
  if (!isHiddenPlsEscrowProtocolMessage({ ...input, text: input.text }, ingestedEscrowIds)) {
    return undefined;
  }
  return localizedLabel;
}
