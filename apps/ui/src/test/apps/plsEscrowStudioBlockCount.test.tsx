// covers: apps.pls-escrow-studio, app.i18n
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { ESCROW_LIMITS } from "../../miniapps/plsEscrowStudio/codec";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import type { Language } from "../../lib/settings";
import { renderApp } from "../render";

beforeAll(async () => {
  await Promise.all((["ar", "pt", "es"] as const).map(loadStudioLocale));
});

/** The Studio in `language` on the CSV template, its Inspector open: `say(n)` is the recovery path's title for `n` blocks. */
async function csvRecovery(language: Language) {
  const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />, { language });
  await user.click(await screen.findByTestId("pls-load-golden"));
  await user.click(screen.getByTestId("pls-template-csv_split"));
  const input = screen.getByTestId("pls-input-timelock");
  const label = document.querySelector(`label[for="${input.id}"]`);
  await user.click(screen.getByTestId("pls-tab-inspector"));
  const say = async (blocks: number | string) => {
    fireEvent.change(screen.getByTestId("pls-input-timelock"), { target: { value: String(blocks) } });
    let text = "";
    await waitFor(() => {
      text = screen.getByTestId("pls-leaf-csv_recovery").querySelector("span")?.textContent ?? "";
      expect(text).not.toBe("");
    });
    return text;
  };
  return { label, say };
}

describe("PLS Escrow Studio's CSV recovery path, said for its count", () => {
  it("English: 1 block, 5 blocks", async () => {
    const { say } = await csvRecovery("en");
    expect(await say(1)).toBe("CSV Safety Recovery (Buyer after 1 block)");
    expect(await say(5)).toBe("CSV Safety Recovery (Buyer after 5 blocks)");
    expect(await say(52_560)).toBe("CSV Safety Recovery (Buyer after 52,560 blocks)");
  });

  it("Arabic: its one, dual, plural for 3 to 10, and singular after 11 to 99 and 100", async () => {
    const { say } = await csvRecovery("ar");
    expect(await say(1)).toBe("استرداد أمان CSV (المشتري بعد كتلة واحدة)");
    expect(await say(2)).toBe("استرداد أمان CSV (المشتري بعد كتلتين)");
    expect(await say(5)).toBe("استرداد أمان CSV (المشتري بعد 5 كتل)");
    expect(await say(10)).toBe("استرداد أمان CSV (المشتري بعد 10 كتل)");
    expect(await say(11)).toBe("استرداد أمان CSV (المشتري بعد 11 كتلة)");
    expect(await say(144)).toBe("استرداد أمان CSV (المشتري بعد 144 كتلة)");
  });

  it("Portuguese: 1 bloco, and 52.560 written as Portuguese writes it, in the Inspector and the Builder's range", async () => {
    const { label, say } = await csvRecovery("pt");
    expect(await say(1)).toBe("Recuperação CSV de Segurança (Comprador após 1 bloco)");
    expect(await say(ESCROW_LIMITS.maxTimelockBlocks)).toBe("Recuperação CSV de Segurança (Comprador após 52.560 blocos)");
    expect(label?.textContent).toBe("Timelock CSV de Recuperação (blocos, 1 a 52.560)");
  });
});

describe("PLS Escrow Studio's timelock and confirmations, read the app language's way", () => {
  it("Portuguese: 1.000 blocks is a thousand, never a 1-block timelock, and 52.560 as its label writes it is the maximum", async () => {
    const { say } = await csvRecovery("pt");
    expect(await say("1.000")).toBe("Recuperação CSV de Segurança (Comprador após 1.000 blocos)");
    expect(await say("52.560")).toBe("Recuperação CSV de Segurança (Comprador após 52.560 blocos)");
    expect(screen.queryByTestId("pls-input-timelock-hint")).toBeNull();
  });

  it("Spanish: 1.000 blocks is a thousand", async () => {
    const { say } = await csvRecovery("es");
    const thousand = await say(1000);
    expect(await say("1.000")).toBe(thousand);
  });

  it("Portuguese: 1.000 confirmations is a thousand, refused by the range's own message, never 1", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />, { language: "pt" });
    await user.click(await screen.findByTestId("pls-load-golden"));
    expect(screen.getByTestId("pls-builder-derived")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("pls-input-confs"), { target: { value: "1.000" } });
    expect(screen.queryByTestId("pls-input-confs-hint")).toBeNull();
    expect(screen.queryByTestId("pls-builder-derived")).toBeNull();
    // Read as 1000, it is out of range: the existing validation notice says so (an unclear text shows none).
    expect(screen.getByTestId("pls-builder-error-notice")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("pls-input-confs"), { target: { value: "6" } });
    expect(screen.getByTestId("pls-builder-derived")).toBeInTheDocument();
  });

  it("English: 1.000 in either field is refused with the whole-numbers hint and builds nothing; 1,000 blocks is a thousand", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />, { language: "en" });
    await user.click(await screen.findByTestId("pls-load-golden"));
    await user.click(screen.getByTestId("pls-template-csv_split"));
    expect(screen.getByTestId("pls-builder-derived")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("pls-input-timelock"), { target: { value: "1.000" } });
    expect(screen.getByTestId("pls-input-timelock-hint")).toHaveTextContent("Whole numbers only");
    expect(screen.getByTestId("pls-input-timelock")).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByTestId("pls-builder-derived")).toBeNull();
    expect(screen.getByTestId("pls-copy-escrow-block")).toBeDisabled();
    fireEvent.change(screen.getByTestId("pls-input-timelock"), { target: { value: "1,000" } });
    expect(screen.queryByTestId("pls-input-timelock-hint")).toBeNull();
    expect(screen.getByTestId("pls-builder-derived")).toBeInTheDocument();
    await user.click(screen.getByTestId("pls-tab-inspector"));
    await waitFor(() =>
      expect(screen.getByTestId("pls-leaf-csv_recovery")).toHaveTextContent("CSV Safety Recovery (Buyer after 1,000 blocks)"),
    );
    await user.click(screen.getByTestId("pls-tab-builder"));

    fireEvent.change(screen.getByTestId("pls-input-confs"), { target: { value: "1.000" } });
    expect(screen.getByTestId("pls-input-confs-hint")).toHaveTextContent("Whole numbers only");
    expect(screen.queryByTestId("pls-builder-derived")).toBeNull();
    expect(screen.queryByTestId("pls-builder-error")).toBeNull();
    expect(screen.getByTestId("pls-copy-escrow-block")).toBeDisabled();
  });
});
