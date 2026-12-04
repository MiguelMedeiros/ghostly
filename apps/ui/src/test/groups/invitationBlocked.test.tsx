// covers: groups.invite, chat.paired.block
import { screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { GroupView } from "@ghostly/browser/shared/types";
import { Sidebar } from "../../components/Sidebar";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { GroupChat } from "../../pages/GroupChat";
import { isolate } from "../../lib/ownStatus";
import { translatorFor } from "../../locales";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

/**
 * An invitation kept from a contact blocked since: my app sends that contact no accept, so Accept went on to
 * "Joining…" and then "unanswered" for nothing. The invitation now says the contact is blocked, offers no Accept, and
 * keeps Decline, which clears it.
 */
const ALICE = "alice".padEnd(52, "y");
type Patch = Partial<NonNullable<GroupView["invitation"]>>;
const blockedInvitation = (patch: Patch = {}) =>
  groupView({ canSend: false, invitation: { linkId: "link-1", contact: "Ana", admin: ALICE, members: 3, accepted: false, blocked: true, ...patch } });

const page = () => <Routes><Route path="/" element={<p>Chat list</p>} /><Route path="/group/:groupId" element={<GroupChat />} /></Routes>;

describe("A blocked contact's kept invitation", () => {
  for (const language of ["en", "pt", "ar"] as const) {
    const t = translatorFor(language);
    const line = t("sidebar.group.inviterBlocked", { contact: isolate("Ana") });

    it(`its chat list row says the contact is blocked, with Decline and no Accept (${language})`, () => {
      fakeEngine.update({ groups: [blockedInvitation()] });
      renderApp(<UpdateProvider><Sidebar /></UpdateProvider>, { language });
      const row = screen.getByTestId("group-row");
      expect(row).toHaveTextContent(line);
      expect(within(row).queryByTestId("group-accept")).toBeNull();
      expect(within(row).getByTestId("group-decline")).toHaveTextContent(t("chat.file.decline"));
    });

    it(`its page says the contact is blocked, with Decline and no Accept (${language})`, () => {
      fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined).update({ groups: [blockedInvitation()] });
      renderApp(page(), { route: "/group/group-1", language });
      const card = screen.getByTestId("group-invitation");
      expect(card).toHaveTextContent(line);
      expect(within(card).queryByTestId("group-accept")).toBeNull();
      expect(within(card).getByTestId("group-decline")).toBeInTheDocument();
    });
  }

  it("says so with no contact's name, and also once its accept went unanswered before the block", () => {
    const t = translatorFor("en");
    fakeEngine.update({ groups: [blockedInvitation({ contact: "", accepted: true, unanswered: true })] });
    renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    const row = screen.getByTestId("group-row");
    expect(row).toHaveTextContent(t("sidebar.group.inviterBlockedUnknown"));
    expect(row).not.toHaveTextContent(t("sidebar.group.unanswered"));
    expect(within(row).queryByTestId("group-accept")).toBeNull();
    expect(within(row).getByTestId("group-decline")).toBeInTheDocument();
  });

  it("Decline still goes: it clears the invitation", async () => {
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined).update({ groups: [blockedInvitation()] });
    const { user, engine } = renderApp(page(), { route: "/group/group-1" });
    engine.on("declineGroupInvitation", () => undefined);
    await user.click(within(screen.getByTestId("group-invitation")).getByTestId("group-decline"));
    expect(engine.callsTo("declineGroupInvitation")).toEqual([{ groupId: "group-1" }]);
  });

  it("unblocked, Accept is back", () => {
    fakeEngine.update({ groups: [blockedInvitation({ blocked: undefined })] });
    renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    expect(within(screen.getByTestId("group-row")).getByTestId("group-accept")).toBeInTheDocument();
    expect(screen.getByTestId("group-row")).not.toHaveTextContent(translatorFor("en")("sidebar.group.inviterBlocked", { contact: isolate("Ana") }));
  });
});
