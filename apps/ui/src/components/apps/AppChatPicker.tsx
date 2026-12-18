import { useEffect, useMemo, useRef, useState } from "react";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { useBackdropDismiss, useDialogFocus } from "../../hooks/useDismiss";
import { useI18n } from "../../contexts/I18nContext";
import { useAppNavigation } from "../../hooks/useAppNavigation";
import { useChatTargets } from "../../hooks/useChatTargets";
import { requestOpenInChat } from "../../lib/apps/running";
import type { OpenAppOptions } from "../../lib/apps/open";
import { chatTargetKeys, findChatTargets } from "../../lib/chatTargets";
import { ChatTargetRow, ChatTargetSearch } from "../chat/ChatTargets";
import { SearchStatus } from "../ui/SearchStatus";
import { Button } from "../wallet/ui";
import { NAME, withName } from "./aroundName";
import { Fingerprint } from "./AppIcon";

/*
 * Open on the Apps page for an app that runs in a chat (its manifest's `view` is `chat`, WISP 1200 § Manifest): which
 * 1:1 chat to open it in, most recent first, from the same list Forward and Share use. Picking one goes to that chat,
 * which opens the app there as its own + → Apps does (the contact gets the "opened" card). Groups never: apps run in
 * 1:1 chats. Found by name as in Forward, with the focus on its search from the start: with a hundred contacts, the
 * one not chatted with lately is typed, not looked for.
 */
export function AppChatPicker({ app, options, shared = false, onClose }: {
  app: InstalledAppView;
  options?: OpenAppOptions;
  /** Another app has its title: the title says whose this one is, with its publisher's fingerprint, as its row does. */
  shared?: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const nav = useAppNavigation();
  const ref = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null), list = useRef<HTMLUListElement>(null);
  useDialogFocus(ref, onClose);
  const backdrop = useBackdropDismiss(onClose);
  const all = useChatTargets();
  // A paired 1:1 chat with its link: where an app's panel is. Told by the target: the picker reads no chat itself.
  const targets = useMemo(() => all.filter((target) => target.kind === "chat" && !!target.target && target.paired), [all]);
  const [query, setQuery] = useState("");
  const shown = useMemo(() => findChatTargets(targets, query), [targets, query]);
  const searchable = targets.length > 0;
  // After the panel took it (useDialogFocus, above): on the search, as Forward's.
  useEffect(() => { if (searchable) search.current?.focus(); }, [searchable]);

  const pick = (linkId: string, path: string) => {
    requestOpenInChat(linkId, { app, ...(options && { options }) });
    onClose();
    nav.conversation(path);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:p-4 animate-fade-in" {...backdrop}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="app-chat-picker-title" data-testid="app-chat-picker"
        className="focus:outline-none w-full sm:max-w-md bg-panel-header border border-border rounded-t-2xl sm:rounded-2xl shadow-2xl pt-5 pl-[max(1.25rem,env(safe-area-inset-left))] pr-[max(1.25rem,env(safe-area-inset-right))] sm:px-5 flex flex-col gap-4 max-h-[85dvh] overflow-y-auto pb-[calc(1.25rem+env(safe-area-inset-bottom))] [[data-keyboard=true]_&]:pb-5">
        <div>
          <h2 id="app-chat-picker-title" className="text-lg font-medium text-text-primary [overflow-wrap:anywhere]">{withName(t("apps.pick.title", { title: NAME }), app.title)}
            {shared && <> <Fingerprint value={app.fingerprint} size="text-xs" /></>}</h2>
          <p className="text-xs text-text-secondary mt-1">{t("apps.pick.hint")}</p>
        </div>
        {searchable && <ChatTargetSearch inputRef={search} list={list} testId="app-chat-picker-search" value={query} onChange={setQuery} />}
        {searchable && <SearchStatus testId="app-chat-picker-found" text={!query.trim() ? "" : shown.length ? t("chat.forward.found", { count: shown.length }) : t("chat.forward.noMatch")} />}
        {/* The search stays in sight while the chats scroll under it; as tall as its rows, as in Forward, and at least
            one row tall when the on-screen keyboard leaves a short screen so the dialog scrolls to the chats. */}
        <div className={`${searchable && shown.length > 0 ? "min-h-14" : "min-h-11"} flex-auto overflow-y-auto`}>
          {!searchable
            ? <p className="text-sm text-text-muted" data-testid="app-chat-picker-none">{t("apps.pick.none")}</p>
            : shown.length === 0
              ? <p className="text-sm text-text-muted" data-testid="app-chat-picker-no-match">{t("chat.forward.noMatch")}</p>
              : (
                <ul ref={list} onKeyDown={chatTargetKeys(search)} className="rounded-xl bg-surface divide-y divide-border overflow-hidden m-0 p-0 list-none" aria-labelledby="app-chat-picker-title">
                  {shown.map((target) => (
                    <li key={target.chat}>
                      <ChatTargetRow target={target} testId="app-chat-picker-chat" onClick={() => pick(target.target!, target.path)} />
                    </li>
                  ))}
                </ul>
              )}
        </div>
        <div className="flex justify-end">
          <Button onClick={onClose}>{t("common.cancel")}</Button>
        </div>
      </div>
    </div>
  );
}
