import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MessageBubble } from "../../components/MessageBubble";
import { useForwarding } from "../../hooks/useForwarding";
import { translateWith } from "../../locales/translate";
import type { ChatMessage } from "../../lib/types";
import { renderApp } from "../render";
import { LANGUAGES, LOCALES } from "./locales";

// covers: chat.forward

/** The select bar's count for one message and for two: French, Italian, Spanish and Portuguese said one in the plural. */
const SELECTED = {
  en: ["1 selected", "2 selected"],
  fr: ["1 sélectionné", "2 sélectionnés"],
  it: ["1 selezionato", "2 selezionati"],
  es: ["1 seleccionado", "2 seleccionados"],
  pt: ["1 selecionada", "2 selecionadas"],
  ar: ["تم تحديد 1", "تم تحديد 2"],
  ja: ["1件選択中", "2件選択中"],
  zh: ["已选择 1 条", "已选择 2 条"],
} as const;

describe("the select bar's count", () => {
  it.each(LANGUAGES)("%s says one chosen message in the singular and two in the plural", (language) => {
    const t = translateWith(LOCALES[language], language);
    // As the bar asks for it, and as a number.
    expect([1, 2].map((count) => t("chat.forward.selected", { count: String(count) }))).toEqual(SELECTED[language]);
    expect([1, 2].map((count) => t("chat.forward.selected", { count }))).toEqual(SELECTED[language]);
  });

  function Timeline({ messages }: { messages: ChatMessage[] }) {
    const forwarding = useForwarding("link-bo", messages);
    return <>
      {messages.map(m => <MessageBubble key={m.id} message={m} peerPubKey="peer" onDelete={() => {}} {...forwarding.rowProps(m)} />)}
      {forwarding.bar}
    </>;
  }
  const messages: ChatMessage[] = [
    { id: "a", text: "first", sender: "peer", timestamp: 1 },
    { id: "b", text: "second", sender: "peer", timestamp: 2 },
  ];

  it("in French, the bar and the toolbar's name say 1 sélectionné, then 2 sélectionnés", async () => {
    const { user } = renderApp(<Timeline messages={messages} />, { language: "fr" });
    await user.click(screen.getAllByTestId("message-options")[1]!);
    await user.click(screen.getByTestId("message-select-start"));
    expect(screen.getByTestId("select-count")).toHaveTextContent(/^1 sélectionné$/);
    expect(screen.getByRole("toolbar", { name: "1 sélectionné" })).toBe(screen.getByTestId("select-bar"));
    fireEvent.click(screen.getByText("first"));
    expect(screen.getByTestId("select-count")).toHaveTextContent(/^2 sélectionnés$/);
    expect(screen.getByRole("toolbar", { name: "2 sélectionnés" })).toBe(screen.getByTestId("select-bar"));
  });
});
