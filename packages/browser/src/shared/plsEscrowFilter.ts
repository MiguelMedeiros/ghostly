import { checkStatusCard, parseEscrowFrame } from "@ghostly/core";

const ESCROW_ID_RE = /^esc_[a-z0-9]{8,48}$/;
const ESCROW_ID_WORD_RE = /\besc_[a-z0-9]{8,48}\b/;
const PLS_GENERATED_SUMMARY_RE = /^(?:🔒|🤝|✍️|🔑|📝|⛓️|✅|⚖️|⏱️|🚫|⚠️)\s/u;
const PLS_CARD_HEADER_FIELD_RE = /^(?:state|role|address|funding|settlement|terms):/i;
const URL_RE = /https?:\/\//i;

interface ParsedEscrowFences {
  validEscrowFences: number;
  escrowIds: string[];
  firstOp?: string;
  outsideLines: string[];
}

function validateFenceBody(
  tag: "pls-escrow" | "pls-escrow-card",
  rawBody: string,
  refNow: number,
): { ok: true; id: string; op: string } | { ok: false } {
  if (tag === "pls-escrow") {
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
    const frameRes = parseEscrowFrame(rawBody, effectiveNow);
    if (!frameRes.ok) return { ok: false };
    return { ok: true, id: frameRes.frame.id, op: frameRes.frame.op };
  }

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

function parsePlsEscrowFences(text: string, refNow: number): ParsedEscrowFences | null {
  const lines = text.split("\n");
  const outsideLines: string[] = [];
  const escrowIds: string[] = [];
  let activeFence:
    | { target: true; tag: "pls-escrow" | "pls-escrow-card"; buf: string[] }
    | { target: false; ch: "`" | "~"; len: number }
    | null = null;
  let validEscrowFences = 0;
  let firstOp: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let indent = 0;
    while (indent < line.length && line.charCodeAt(indent) === 0x20 && indent < 4) indent++;
    const ch = indent < 4 && indent < line.length ? line[indent] : "";
    let len = 0;
    if (ch === "`" || ch === "~") {
      while (indent + len < line.length && line[indent + len] === ch) len++;
    }
    const isFence = len >= 3;
    const rest = isFence ? line.slice(indent + len).trim() : "";

    if (!activeFence) {
      if (isFence && !(ch === "`" && rest.includes("`"))) {
        if (ch === "`" && len === 3 && (rest === "pls-escrow" || rest === "pls-escrow-card")) {
          activeFence = { target: true, tag: rest, buf: [] };
        } else {
          activeFence = { target: false, ch: ch as "`" | "~", len };
        }
        continue;
      }
      const trimmed = line.trim();
      if (trimmed) outsideLines.push(trimmed);
      continue;
    }

    if (
      isFence &&
      ((activeFence.target && ch === "`" && len >= 3) ||
        (!activeFence.target && ch === activeFence.ch && len >= activeFence.len)) &&
      rest.length === 0
    ) {
      if (activeFence.target) {
        const checked = validateFenceBody(
          activeFence.tag,
          activeFence.buf.join("\n").trim(),
          refNow,
        );
        if (!checked.ok) return null;
        validEscrowFences++;
        escrowIds.push(checked.id);
        firstOp ??= checked.op;
      }
      activeFence = null;
      continue;
    }

    if (activeFence.target) {
      activeFence.buf.push(line);
    }
  }

  if (activeFence?.target) return null;
  return { validEscrowFences, escrowIds, firstOp, outsideLines };
}

/**
 * Fast synchronous check identifying pure WISP 208 (`pls-escrow/1`) protocol transport messages.
 * When `ingestedEscrowIds` is supplied (timeline views in `Chat`, `GroupChat`, `MessageBubble`),
 * a row is hidden ONLY if every referenced escrow `id` is actually ingested in `state.escrows`
 * for that `linkId`, so rejected/unknown escrow frames remain visible as normal chat bubbles.
 * Never hides messages carrying files, payments, URLs, `@` mentions, or human prose.
 */
export function isHiddenPlsEscrowProtocolMessage(
  message: {
    text: string;
    timestamp?: number;
    card?: { kind?: string; id?: string };
    file?: unknown;
    paymentId?: unknown;
    event?: unknown;
    systemEvent?: unknown;
    callEvent?: unknown;
  },
  ingestedEscrowIds?: ReadonlySet<string> | null,
): boolean {
  if (
    message.event ||
    message.systemEvent ||
    message.callEvent ||
    message.file ||
    message.paymentId
  ) {
    return false;
  }
  if (message.card?.kind === "escrow") {
    const cardId = message.card.id;
    if (typeof cardId !== "string" || !ESCROW_ID_RE.test(cardId)) return false;
    return ingestedEscrowIds ? ingestedEscrowIds.has(cardId) : true;
  }
  if (typeof message.text !== "string" || !message.text.includes("```pls-escrow")) {
    return false;
  }
  if (message.text.length > 96_000) return false;

  const refNow = Math.max(
    Date.now(),
    typeof message.timestamp === "number" && Number.isSafeInteger(message.timestamp)
      ? message.timestamp
      : 0,
  );
  const parsed = parsePlsEscrowFences(message.text, refNow);
  if (!parsed || parsed.validEscrowFences === 0 || parsed.escrowIds.length === 0) {
    return false;
  }
  if (ingestedEscrowIds && !parsed.escrowIds.every((id) => ingestedEscrowIds.has(id))) {
    return false;
  }

  const { outsideLines } = parsed;
  if (outsideLines.length === 0) return true;

  const head = outsideLines[0]!;
  if (URL_RE.test(head) || head.includes("@")) return false;

  if (/^\[escrow\s+esc_[a-z0-9]{8,48}\]/i.test(head) && outsideLines.length <= 10) {
    return outsideLines
      .slice(1)
      .every((l) => PLS_CARD_HEADER_FIELD_RE.test(l) && !URL_RE.test(l) && !l.includes("@"));
  }

  if (outsideLines.length === 1 && head.length <= 240) {
    return PLS_GENERATED_SUMMARY_RE.test(head) && ESCROW_ID_WORD_RE.test(head);
  }

  return false;
}

/** Localized 1-line summary for sidebar previews when the newest row is a pure WISP 208 protocol frame (never echoes untrusted text). */
export function plsEscrowPreviewLine(
  input: string | { text?: string | null },
  localizedLabel = "🔒 Taproot Escrow",
): string | undefined {
  const text = typeof input === "string" ? input : input.text;
  if (typeof text !== "string" || !isHiddenPlsEscrowProtocolMessage({ text })) {
    return undefined;
  }
  return localizedLabel;
}
