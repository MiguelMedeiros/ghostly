import type { Language } from "../lib/settings";
import type { StudioChatContext, StudioMode, StudioTabId } from "./plsEscrowStudio/PlsEscrowStudio";

export type { StudioChatContext, StudioMode, StudioTabId };

export const PLS_ESCROW_STUDIO_ID = "pls-escrow-studio" as const;

export interface StudioMiniAppMeta {
  id: typeof PLS_ESCROW_STUDIO_ID;
  wisp: "208";
  version: string;
}

export const BUILT_IN_STUDIO_MINIAPPS: readonly StudioMiniAppMeta[] = [
  {
    id: PLS_ESCROW_STUDIO_ID,
    wisp: "208",
    version: "1.0.0",
  },
];

export interface LauncherCopy {
  section: string;
  title: string;
  tagline: string;
  badge: string;
}

const LAUNCHER_COPY: Record<Language, LauncherCopy> = {
  en: {
    section: "Built-in Studios",
    title: "PLS Escrow Studio",
    tagline: "2-of-3 Taproot contracts, script-tree inspector & arbitrator directory (Signet / Testnet)",
    badge: "WISP 208 · Testnet",
  },
  pt: {
    section: "Estúdios Integrados",
    title: "PLS Escrow Studio",
    tagline: "Contratos Taproot 2-de-3, inspetor de árvore de scripts e diretório de árbitros (Signet / Testnet)",
    badge: "WISP 208 · Testnet",
  },
  es: {
    section: "Estudios Integrados",
    title: "PLS Escrow Studio",
    tagline: "Contratos Taproot 2-de-3, inspector de scripts y directorio de árbitros (Signet / Testnet)",
    badge: "WISP 208 · Testnet",
  },
  fr: {
    section: "Studios Intégrés",
    title: "PLS Escrow Studio",
    tagline: "Contrats Taproot 2-sur-3, inspecteur d'arbre de scripts et annuaire d'arbitres (Signet / Testnet)",
    badge: "WISP 208 · Testnet",
  },
  it: {
    section: "Studio Integrati",
    title: "PLS Escrow Studio",
    tagline: "Contratti Taproot 2-su-3, ispettore albero di script ed elenco arbitri (Signet / Testnet)",
    badge: "WISP 208 · Testnet",
  },
  ar: {
    section: "الاستوديوهات المدمجة",
    title: "استوديو الضمان PLS",
    tagline: "عقود Taproot بصيغة 2 من 3 وفاحص شجرة السكربت ودليل المحكّمين (Signet / Testnet)",
    badge: "WISP 208 · Testnet",
  },
  ja: {
    section: "内蔵スタジオ",
    title: "PLS Escrow Studio",
    tagline: "2-of-3 Taproot 契約・スクリプトツリー検査・仲裁人ディレクトリ (Signet / Testnet)",
    badge: "WISP 208 · Testnet",
  },
  zh: {
    section: "内置工作室",
    title: "PLS 托管工作室",
    tagline: "2-of-3 Taproot 合约、脚本树检查器与签名仲裁员目录 (Signet / Testnet)",
    badge: "WISP 208 · Testnet",
  },
};

export function studioLauncherCopy(language: Language): LauncherCopy {
  return LAUNCHER_COPY[language] ?? LAUNCHER_COPY.en;
}

/**
 * Dynamic chunk boundary: `PlsEscrowStudio` loads only when opened, then `language`'s Studio strings (a chunk per
 * language), so it opens in them rather than in English first.
 */
export async function loadPlsEscrowStudio(language: Language = "en") {
  const studio = await import("./plsEscrowStudio/PlsEscrowStudio");
  await studio.loadStudioLocale(language);
  return studio;
}
