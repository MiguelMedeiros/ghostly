import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Actions, chosenInForcedColors } from "../../components/wallet/ui";
import { renderApp } from "../render";

// covers: app.accessibility, app.theme, wallet.history

const FORCED_CLASSES = chosenInForcedColors.split(" ");

describe("Wallet Actions tabs in forced colors", () => {
  it("marks only the selected Receive, Send, or History tab with chosenInForcedColors", async () => {
    const { rerender } = renderApp(
      <Actions value="receive" onChange={() => {}} actions={["receive", "send", "history"]} />,
    );

    expect(screen.getByTestId("wallet-receive")).toHaveClass(...FORCED_CLASSES);
    for (const cls of FORCED_CLASSES) {
      expect(screen.getByTestId("wallet-send")).not.toHaveClass(cls);
      expect(screen.getByTestId("wallet-history")).not.toHaveClass(cls);
    }

    rerender(<Actions value="send" onChange={() => {}} actions={["receive", "send", "history"]} />);
    expect(screen.getByTestId("wallet-send")).toHaveClass(...FORCED_CLASSES);
    for (const cls of FORCED_CLASSES) {
      expect(screen.getByTestId("wallet-receive")).not.toHaveClass(cls);
      expect(screen.getByTestId("wallet-history")).not.toHaveClass(cls);
    }
  });
});
