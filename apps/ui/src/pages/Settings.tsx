import { useState, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useSettings } from "../contexts/SettingsContext";
import { useI18n, type TranslationKey } from "../contexts/I18nContext";
import { useLockScreen } from "../contexts/LockScreenContext";
import { useUpdate } from "../contexts/UpdateContext";
import { updateFailure } from "../lib/updateFailure";
import { reducedMotion } from "../lib/motion";
import { canInstall, isAppleMobile, isMacSafari, startInstall, useInstallState } from "../lib/installPrompt";
import { browserPrompts, reconsiderPersist, requestPersist, useStorageProtection } from "../lib/storagePersistence";
import { storageBreakdown, useDesktopStorage } from "../lib/desktopStorage";
import { isNoPushService, noPushService, pushPlatform, pushUnavailable, setWake, setWakeOnline, useNoPushService, useWakeOn, useWakeOnline, wakeIsOn } from "../lib/wakePush";
import { noticePlace, noticeSettings, notificationPermission, openNoticeSettings, requestNotifications, type NoticePermission } from "../lib/notifications";
import { forgetChatNotices } from "../lib/chatNotices";
import { getVersion } from "@tauri-apps/api/app";
import { NetworkSettings } from "../components/NetworkSettings";
import { ForkRows } from "../components/devices/Forks";
import { DomainProofSettings } from "../components/DomainProofSettings";
import { MediaSettings } from "../components/MediaSettings";
import { BlockedContacts } from "../components/settings/BlockedContacts";
import { ProtectedPaymentsSettings } from "../components/settings/ProtectedPaymentsSettings";
import { GroupDownloadsRow } from "../components/settings/GroupDownloads";
import { StayConnectedRow } from "../components/settings/StayConnected";
import { StartTimesRow } from "../components/settings/StartTimes";
import { androidApp } from "../lib/touchOnly";
import { TranslateSettings } from "../components/settings/TranslateSettings";
import { TextSizeSetting } from "../components/settings/TextSize";
import { translateOffered } from "../lib/translateSettings";
import { Block, ButtonGroup, Field, FieldGrid, InputGroup, LinkRow, Page, Row, Section } from "../components/layout";
import { ColorSwatches } from "../components/ColorSwatches";
import { ProfileBadge } from "../components/ProfileBadge";
import { useIsMobile } from "../hooks/useIsMobile";
import { useFocusKept } from "../hooks/useFocusKept";
import { useMyAvatar } from "../hooks/useAvatars";
import { activeProfileId, currentProfile, listProfiles } from "../lib/profiles";
import { tryLockPassword, waitSeconds } from "../lib/lockAttempts";
import { openProfileSwitcher, useProfileGlances } from "../hooks/useProfileSwitcher";
import { NeedsYouDot, NeedsYouList } from "../components/NeedsYou";
import type { NeedsYou } from "../lib/needsYou";
import { usePlatformValue } from "../hooks/useServicesPlatform";
import { servicesPlatform } from "../lib/platform";
import { Button, Switch, chosenInForcedColors } from "../components/wallet/ui";
import { setLoadPublicProfiles, useLoadPublicProfiles } from "../hooks/usePublicProfileRequest";
import { setSendTyping, useSendTyping } from "../hooks/useTyping";
import { useSharePresence } from "../hooks/useOwnStatus";
import { setSharePresence } from "../lib/ownStatus";
import { ReloadButton } from "../components/ui/ReloadButton";
import { Select } from "../components/ui/Select";
import { Toast } from "../components/ui/Toast";
import { useToast } from "../hooks/useToast";
import { useOwnNameField } from "../hooks/useOwnNameField";
import { SecretGuardDialog } from "../components/SecretGuardDialog";
import { FieldError } from "../components/ui/FieldError";
import { focusLost, focusToRetype } from "../lib/focus";
import { CATEGORY_PREVIEW, categoryOn } from "../lib/cues";
import { playSound } from "../lib/sounds";
import { clearAllData } from "../lib/clearData";
import { useAppsAvailable } from "../lib/apps/flag";
import { lockPasswordMin, useDeviceSet } from "../lib/devices";
import { useEngineValue } from "../lib/engineState";
import { engine } from "@ghostly/browser/platform/engine";
import {
  hashPassword,
  getStorageUsage,
  formatBytes,
  LANGUAGE_OPTIONS,
  COLOR_SCHEME_OPTIONS,
  APP_WEBSITE,
  APP_LICENSE,
  CUE_CATEGORIES,
  DEFAULT_CUES,
  type ColorScheme,
  type Language,
} from "../lib/settings";
import { deleteAllSessions, listSessions } from "../lib/storage";
import { stopPlayingFrom } from "../lib/nowPlaying";
import { chatPath } from "../lib/url";
import { anyChatOnCall, declineAllRingsIn, useAnyChatOnCall } from "../lib/chatsOnCall";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { peekEnabled, peekNotifies } from "../lib/profilePeek";
import { externalLinkProps, isDesktopApp } from "../lib/externalLink";
import { problemLine } from "../lib/problemText";
import { listText } from "../lib/listText";
import { hasMediaDevices } from "../lib/mediaDevices";
import { navOnly, readNav } from "../lib/navigation";
import { formatAt } from "../lib/time";
import { SECTION_TITLE, SETTINGS_SECTIONS, isOldSection, offersHyperdhtRelay, sectionInView, settingsPath, settingsSection, type SettingEntry, type SettingNeeds, type SettingsSection } from "../lib/settingsSections";
import { SettingsIndex, SettingsMenu, SettingsSearch } from "../components/settings/SettingsMenu";

/** The fields of the lock password form, each with its own error line. */
type PasswordField = "current" | "new" | "confirm";

/** What "Clear all data" erases, as its confirmation lists it (lib/clearData.ts). */
const CLEAR_ITEMS = ["chats", "groups", "services", "profile", "identities", "settings", "storage"] as const;

/** Which sections are drawn: on a phone the one its address names (none on the menu), on a wider screen all of them. */
interface SectionView { phone: boolean; section: SettingsSection | null }

/**
 * One section's options. On a phone it is the whole screen, whose title already names it: its first card's
 * heading is left to screen readers there.
 */
function SettingsGroup({ id, view, children }: { id: SettingsSection; view: SectionView; children: ReactNode }) {
  const { t } = useI18n();
  if (view.phone && view.section !== id) return null;
  if (id === "media" && !hasMediaDevices()) {
    // No devices to pick here: no empty space for them on the whole page, and one line on the section's own screen
    // (opened by its address), not an empty screen.
    if (!view.phone) return null;
    return (
      <Section title={t("settings.media.title")} testId="settings-media-none">
        <Row label={t("settings.media.none")} info={t("settings.media.noneInfo")} />
      </Section>
    );
  }
  return (
    <div id={`settings-section-${id}`} data-settings-section={id} className={`space-y-6 scroll-mt-2 ${view.phone ? "[&>section:first-child>h2]:sr-only" : ""}`}>
      {children}
    </div>
  );
}

/**
 * The line of a section's card that shows `label` (an option the search found by it), or the whole card when `label`
 * is the card's own title (Blocked contacts); null while it is not drawn.
 */
function optionLine(group: HTMLElement, label: string): HTMLElement | null {
  const named = [...group.querySelectorAll<HTMLElement>("*")]
    .find((el) => el.textContent?.trim() === label && ![...el.children].some((child) => child.textContent?.trim() === label));
  return named ? (named.closest<HTMLElement>("section > div > *, section") ?? named) : null;
}

/**
 * Scrolls the page to a section's top, or to the block inside it a link named (`field`) once that is drawn. An option
 * the search found there (`option`, its label) that would stay below the window's end from the section's top is
 * scrolled to instead (`optionLine`): Domain lookups, at Network's end, was off screen.
 */
function scrollToSection(section: SettingsSection, field: string | null, behavior: ScrollBehavior, option: string | null = null) {
  const group = document.getElementById(`settings-section-${section}`);
  const line = group && option && !field ? optionLine(group, option) : null;
  if (group && line) {
    const room = group.closest<HTMLElement>("[data-page-body]")?.clientHeight || window.innerHeight;
    if (line.getBoundingClientRect().bottom - group.getBoundingClientRect().top > room) {
      // A card found by its title goes to the top, its lines under it; a line, to the window's end.
      line.scrollIntoView({ block: line.localName === "section" ? "start" : "end", behavior });
      return;
    }
  }
  ((field && document.getElementById(field)) || group)?.scrollIntoView({ block: "start", behavior });
}

export function Settings() {
  const nav = useAppNavigation();
  const { settings, updateColorScheme, updateLanguage, updateLockScreen, updateNotifications,
    updateReduceMotion, updateChatListDensity, updateCheckForUpdates, updateLinkPreviews, updateProfilePeek, randomizeNickname, followStored } =
    useSettings();
  const nickname = useOwnNameField();
  const { t, languageNotLoaded, languageFailedAgain, retryLanguage } = useI18n();
  const { lock } = useLockScreen();
  const update = useUpdate();
  // Check now found a version this install only links to (a Linux .deb or .rpm): Download takes the button's place, and
  // the focus goes on to it, not to the page. Only to Download: a button left there (Check now once the ⓘ goes, as a
  // check starts on its own) can turn into Update and restart, and the next Enter would install. The row takes it then.
  const updateRow = useRef<HTMLDivElement>(null);
  useFocusKept(updateRow, () => updateRow.current?.querySelector<HTMLElement>("a[data-update-action]") ?? null);
  // The language that did not load comes (Try again, or asked again by itself) while the line's Try again or Reload has
  // the focus: the line goes with them, and the focus goes to the Language select, not to the page.
  const languageRow = useRef<HTMLDivElement>(null);
  useFocusKept(languageRow, () => languageRow.current?.querySelector<HTMLElement>('[data-testid="settings-language"]') ?? null);
  const chosenLanguageName = LANGUAGE_OPTIONS.find((option) => option.value === settings.language)?.native ?? settings.language;
  const install = useInstallState();
  // Wake-up push (WISP 401 § Wake-up push): the installed web app only.
  const canWake = !!pushPlatform();
  const wakeOn = useWakeOn();
  const [wakeBusy, setWakeBusy] = useState(false);
  // A refusal is kept as it came and written at render: a change of Language further up the page does not redraw this.
  const [wakeError, setWakeError] = useState<{ cause: unknown; noPush?: boolean } | null>(null);
  // A browser with no push service (Chromium without Google Play services: GrapheneOS's Vanadium): found once and kept
  // for the browser (lib/wakePush.ts `noPushService`), so the switch reads as unavailable with why, until Try again.
  const wakeNoPush = useNoPushService() && !wakeOn;
  const wakeHintId = useId();
  const changeWake = async (on: boolean) => {
    setWakeBusy(true);
    setWakeError(null);
    try { await setWake(on); } catch (e) {
      // No push service: kept for the browser, the row says so itself for as long as it is and wake-ups are off (a line
      // of this page's when the browser's storage refused to keep it, or a refused New token left them on).
      if (on && isNoPushService(e)) { if (!noPushService() || wakeIsOn()) setWakeError({ cause: e, noPush: true }); } else setWakeError({ cause: e });
    } finally { setWakeBusy(false); }
  };
  const wakeErrorLine = wakeError && (wakeError.noPush ? t("pwa.wakeNoPushService") : problemLine(wakeError.cause, t));
  // Online notices ride on the same subscription: the switch shows while one is shared, on by default.
  const wakeOnline = useWakeOnline();
  const [wakeOnlineError, setWakeOnlineError] = useState<{ cause: unknown } | null>(null);
  const changeWakeOnline = async (on: boolean) => {
    setWakeOnlineError(null);
    try { await setWakeOnline(on); } catch (e) { setWakeOnlineError({ cause: e }); }
  };
  const isMobile = useIsMobile();
  const profile = currentProfile();
  const myAvatar = useMyAvatar();
  const canSwitch = usePlatformValue(() => !!servicesPlatform?.features.profiles);
  // Network's HyperDHT relay, which the Desktop shows only with Hide my IP on; offered until the network is read.
  const hyperdhtRelay = usePlatformValue(() => { const network = servicesPlatform?.getNetwork(); return !network || offersHyperdhtRelay(network); });
  const glances = useProfileGlances();
  const peekOn = peekEnabled(settings, isDesktopApp());
  const loadPublicProfiles = useLoadPublicProfiles();
  const sendTyping = useSendTyping();
  const sharePresence = useSharePresence();

  // Which section the address names (`/settings/appearance`); an old address (`/settings/advanced`) leads to its new place.
  const params = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const section = settingsSection(params.section);
  const view: SectionView = { phone: isMobile, section };
  useEffect(() => {
    // Once the entry knows what is under it (a deep link is given that first), it takes the new address in its place.
    if (isOldSection(params.section) && section && readNav(location.state)) void navigate(settingsPath(section), { replace: true, state: location.state });
  }, [location.key]); // eslint-disable-line react-hooks/exhaustive-deps -- once per entry
  // A phone's menu and a section's screen take each other's place, and the focus on the line or the Back that went falls
  // to the page: the section's screen gives it to its title, the menu to the line of the section just left. (The header's
  // Back may be the same button on both screens, but the menu hides it: a focus there is lost too.)
  const shownSection = useRef(section);
  useLayoutEffect(() => {
    const left = shownSection.current;
    shownSection.current = section;
    if (!isMobile || left === section || !(focusLost() || document.activeElement?.getAttribute("data-testid") === "page-back")) return;
    const target = section ? `[data-testid="settings-${section}-page"] h1` : `[data-testid="settings-open-${left}"]`;
    document.querySelector<HTMLElement>(target)?.focus();
  }, [section, isMobile]);
  // A wide screen: the index shows the section in view, and an address naming one scrolls to it.
  const content = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState<SettingsSection>(section ?? SETTINGS_SECTIONS[0]);
  const picked = useRef<SettingsSection | null>(null);
  // The section picked in the index or named by the address: marked while in view, until the page is scrolled by hand.
  const wanted = useRef<SettingsSection | null>(section);
  // How the page went to it: smoothly from the index, at once from an address.
  const glide = useRef<ScrollBehavior>("auto");
  // A block inside the section the link named (`{ field }` in its state: the call note's TURN server, below Network's
  // relay lists): the page goes to it rather than to the section's top, on a phone too, until scrolled by hand.
  const asked = (location.state as { field?: unknown } | null)?.field;
  const linkedField = typeof asked === "string" ? asked : null;
  const wantedField = useRef(linkedField);
  // The option the search found, by its label key: on a phone's menu it goes with the section's address (`{ option }`),
  // on a wider screen from `found` to `pick`. Its label, while the page goes to it (`scrollToSection`).
  const foundOption = useRef<TranslationKey | null>(null);
  const named = (location.state as { option?: unknown } | null)?.option;
  const linkedOption = typeof named === "string" ? named as TranslationKey : null;
  const wantedOption = useRef<string | null>(null);
  useEffect(() => {
    if (!section) return;
    // A phone turned on its side with one of the section's fields being typed in: the page of every section goes to
    // that field, not to the section's top, where the keyboard left the field out of sight.
    const typing = document.activeElement;
    const kept = !isMobile && typing instanceof HTMLElement && typing.id && typing.matches("input, textarea, select")
      && document.getElementById(`settings-section-${section}`)?.contains(typing) ? typing.id : null;
    wantedField.current = linkedField ?? kept;
    if (isMobile) {
      if (linkedField) document.getElementById(linkedField)?.scrollIntoView({ block: "start" });
      if (linkedField || !linkedOption) return;
      // Network's options are drawn once its settings load: the screen goes to the option once it is there.
      const option = t(linkedOption);
      const group = document.getElementById(`settings-section-${section}`);
      const go = () => !!group && !!optionLine(group, option) && (scrollToSection(section, null, "auto", option), true);
      if (!group || go()) return;
      const drawn = new ResizeObserver(() => { if (go()) drawn.disconnect(); });
      drawn.observe(group);
      const enough = setTimeout(() => drawn.disconnect(), 3_000);
      return () => { drawn.disconnect(); clearTimeout(enough); };
    }
    wanted.current = section;
    if (picked.current === section) { picked.current = null; return; } // picked in the index: already on its way there
    glide.current = "auto";
    wantedOption.current = linkedOption && t(linkedOption);
    scrollToSection(section, wantedField.current, "auto", wantedOption.current);
    setInView(section);
  }, [section, isMobile, linkedField, linkedOption]); // eslint-disable-line react-hooks/exhaustive-deps -- not again for a new language
  useEffect(() => {
    const body = content.current?.closest<HTMLElement>("[data-page-body]");
    if (isMobile || !body) return;
    const onScroll = () => {
      const view = body.getBoundingClientRect();
      const boxes = [...body.querySelectorAll<HTMLElement>("[data-settings-section]")].map((group) => {
        const box = group.getBoundingClientRect();
        return { section: group.dataset.settingsSection as SettingsSection, top: box.top, bottom: box.bottom };
      });
      const atEnd = body.scrollTop > 0 && body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
      setInView(sectionInView(boxes, view.top + 48, view.bottom, atEnd, wanted.current));
    };
    // Scrolled by hand (wheel, touch, keys, the scroll bar): the section at the top is marked again.
    const byHand = (event: Event) => { if (event.type !== "pointerdown" || event.target === body) { wanted.current = null; wantedField.current = null; wantedOption.current = null; } };
    const hands = ["wheel", "touchmove", "keydown", "pointerdown"] as const;
    body.addEventListener("scroll", onScroll, { passive: true });
    for (const type of hands) body.addEventListener(type, byHand, { passive: true });
    // A section above the wanted one drawn late (Network once its settings load) moves it down while a smooth scroll
    // still heads for its old place, which ends short of it: the page goes on to where it is now.
    const moved = new ResizeObserver(() => {
      if (wanted.current) scrollToSection(wanted.current, wantedField.current, glide.current, wantedOption.current);
    });
    if (content.current) moved.observe(content.current);
    return () => {
      moved.disconnect();
      body.removeEventListener("scroll", onScroll);
      for (const type of hands) body.removeEventListener(type, byHand);
    };
  }, [isMobile]);
  const pick = (to: SettingsSection) => {
    wanted.current = to;
    wantedField.current = null;
    // Picked among the search's results (`found`), not in the index: the option it found, too.
    wantedOption.current = foundOption.current && t(foundOption.current);
    foundOption.current = null;
    glide.current = reducedMotion() ? "auto" : "smooth";
    scrollToSection(to, null, glide.current, wantedOption.current);
    setInView(to);
    // The page stays where it is; its address names the section, so a reload comes back to it.
    if (to === section) return;
    picked.current = to;
    void navigate(settingsPath(to), { replace: true, state: navOnly(location.state) });
  };

  const [lockEnabled, setLockEnabled] = useState(settings.lockScreen.enabled);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [timeoutMinutes, setTimeoutMinutes] = useState(
    settings.lockScreen.timeoutMinutes
  );
  // The lock as another tab of the app may have changed it since this page opened.
  useEffect(() => {
    setLockEnabled(settings.lockScreen.enabled);
    setTimeoutMinutes(settings.lockScreen.timeoutMinutes);
  }, [settings.lockScreen.enabled, settings.lockScreen.timeoutMinutes]);
  // What a password or data action says: a floating card near where the person is looking, not a line at the top of the page.
  const notice = useToast();
  // A refused password: which field, and why, shown right under it.
  const [passwordError, setPasswordError] = useState<{ field: PasswordField; text: string } | null>(null);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const passwordId = useId();
  const passwordInputs = { current: useRef<HTMLInputElement>(null), new: useRef<HTMLInputElement>(null), confirm: useRef<HTMLInputElement>(null) };
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  // The form opened by the person (the lock switch, Change password): its first field takes the focus, and the keyboard comes up.
  const focusPasswordForm = useRef(false);
  const openPasswordForm = () => { focusPasswordForm.current = true; setShowPasswordForm(true); };
  useLayoutEffect(() => {
    if (!showPasswordForm || !focusPasswordForm.current) return;
    // Not drawn yet (a phone still on the menu, about to open the section): once it is.
    const first = passwordInputs.current.current ?? passwordInputs.new.current;
    if (!first) return;
    focusPasswordForm.current = false;
    first.focus();
  }, [showPasswordForm, section, isMobile]); // eslint-disable-line react-hooks/exhaustive-deps -- the refs are read when it is drawn
  // The form closed (set, changed, removed, Cancel) with the focus in it: the focus goes back to what opened it, not to
  // the page. Change password once it stays (a change), else the Lock Screen switch (a password set, removed, given up).
  const lockSwitch = useRef<HTMLButtonElement>(null);
  const passwordEdit = useRef<HTMLButtonElement>(null);
  const focusPasswordOpener = useRef<"lock" | "edit" | null>(null);
  const closePasswordFormTo = (opener: "lock" | "edit") => { focusPasswordOpener.current = opener; setShowPasswordForm(false); };
  useLayoutEffect(() => {
    const opener = focusPasswordOpener.current;
    focusPasswordOpener.current = null;
    if (opener && focusLost()) (opener === "edit" ? passwordEdit : lockSwitch).current?.focus();
  }, [showPasswordForm]);
  // Counted as the page opens, so the Desktop's count below sees no change (that is Delete all chats, recounted twice more).
  const [storageInfo, setStorageInfo] = useState(getStorageUsage);
  // Whether the browser may clear this device's storage (lib/storagePersistence). Nothing on Desktop: no browser evicts it.
  const { protection, estimate } = useStorageProtection();
  // The Desktop's own count (lib/desktopStorage): its WebView's storage plus the profile's files on disk.
  const desktopStorage = useDesktopStorage(isDesktopApp(), storageInfo.used);
  const desktopUsed = desktopStorage && storageBreakdown(desktopStorage);
  const [protecting, setProtecting] = useState(false);
  const [confirmClearData, setConfirmClearData] = useState(false);
  const [clearState, setClearState] = useState<"idle" | "clearing" | "failed" | "cleared">("idle");
  const clearing = clearState === "clearing" || clearState === "cleared";
  // Installed mini-apps and their data go too; the line shows only where Apps does.
  const appsOn = useAppsAvailable();
  const [confirmDeleteChats, setConfirmDeleteChats] = useState(false);
  const [chatCount, setChatCount] = useState(0);
  // No chat is deleted under its call (lib/chatsOnCall.ts): while one is on or rings, Delete all chats says to end it first.
  const chatsOnCall = useAnyChatOnCall();
  // Clear and Delete all chats swap their button for a confirm and back: the focus goes to what took the pressed button's place, not to the page.
  const dataButtons = { clear: useRef<HTMLButtonElement>(null), clearCancel: useRef<HTMLButtonElement>(null), deleteChats: useRef<HTMLButtonElement>(null), deleteChatsCancel: useRef<HTMLButtonElement>(null) };
  const focusDataButton = useRef<keyof typeof dataButtons | null>(null);
  const confirmData = (which: "clear" | "deleteChats", open: boolean) => {
    // A confirm that is off cannot keep the focus: its Cancel takes it.
    focusDataButton.current = !open ? which : which === "clear" ? "clearCancel" : chatsOnCall ? "deleteChatsCancel" : null;
    if (which === "clear") { setConfirmClearData(open); setClearState("idle"); }
    else setConfirmDeleteChats(open);
  };
  useLayoutEffect(() => {
    const which = focusDataButton.current;
    focusDataButton.current = null;
    if (which) dataButtons[which].current?.focus();
  }, [confirmClearData, confirmDeleteChats]); // eslint-disable-line react-hooks/exhaustive-deps -- the refs are read when it is drawn
  const [noticePermission, setNoticePermission] = useState<NoticePermission>("default");
  const [requestingNotice, setRequestingNotice] = useState(false);
  useEffect(() => {
    const refresh = () => { void notificationPermission().then(setNoticePermission); };
    refresh(); window.addEventListener("focus",refresh);
    return () => window.removeEventListener("focus",refresh);
  }, []);
  const toggleNotices = async () => {
    if (settings.notifications.systemEnabled) { updateNotifications({systemEnabled:false}); return; }
    setRequestingNotice(true);
    const permission = await requestNotifications();
    setNoticePermission(permission);
    updateNotifications({systemEnabled:permission==="granted"});
    // Allowed to notify: a browser that refused to protect the storage before may say yes now.
    if (permission === "granted") void reconsiderPersist();
    setRequestingNotice(false);
  };
  const [appVersion, setAppVersion] = useState("0.0.0");

  const hasPassword = !!settings.lockScreen.passwordHash;
  // A profile on several devices (WISP 06) keeps a lock password of 8 characters or more: it cannot be shortened,
  // turned off or removed here. One with no device set keeps today's rule.
  const devices = useDeviceSet(0);
  /**
   * Whether the profile has a device set, for a password action: asked now when the page's read has not answered yet
   * (an engine still starting), so a profile on one device is not held to the rule of a set. When the call fails, as
   * if there were one: the stricter rule.
   */
  const hasDeviceSet = async (): Promise<boolean> => {
    if (devices) return devices.state !== "single";
    return engine.call("deviceSet").then((view) => view.state !== "single", () => true);
  };
  // The push address contacts hold is another device's (WISP 06 § Push and the phone): this one is not woken by it.
  // Read alone, so a state that changes nothing here (a file's progress, up to 20 a second) does not draw the page again.
  const wakeAwayKey = useEngineValue((state) => state?.wakeOwner === "away" && state.settings.wake ? state.settings.wake.device ?? "" : null);
  const wakeAway = wakeAwayKey !== null;
  const wakeAwayDevice = wakeAway ? devices?.devices.find((device) => device.key === wakeAwayKey)?.name : undefined;

  useEffect(() => {
    setChatCount(listSessions().length);
    getVersion().then(setAppVersion).catch(() => setAppVersion("0.0.0"));
  }, []);

  const handleColorSchemeChange = (scheme: ColorScheme) => {
    updateColorScheme(scheme);
  };

  const handleLanguageChange = (language: Language) => {
    updateLanguage(language);
  };

  const handleTimeoutChange = (minutes: number) => {
    setTimeoutMinutes(minutes);
    updateLockScreen({ timeoutMinutes: minutes });
  };

  const handleLockToggle = async () => {
    if (!lockEnabled && !hasPassword) {
      openPasswordForm();
      return;
    }

    if (lockEnabled && (await hasDeviceSet())) {
      notice.show(t("devices.password.keep"));
      return;
    }
    if (lockEnabled) {
      setLockEnabled(false);
      updateLockScreen({ enabled: false });
    } else {
      setLockEnabled(true);
      updateLockScreen({ enabled: true });
    }
  };

  /** A password refused: said under its field and in the floating card, and the field is ready to be typed again. */
  const refusePassword = (which: PasswordField, text: string, title: string) => {
    setPasswordError({ field: which, text });
    notice.show(text, { title });
    focusToRetype(passwordInputs[which].current);
  };

  /** The current password typed, paced with the lock screen's own count; refused under its field when wrong or waiting. */
  const currentPasswordAccepted = async (storedHash: string, title: string) => {
    const tried = await tryLockPassword(activeProfileId(), currentPassword, storedHash);
    if (tried.waited) refusePassword("current", t("lockScreen.tooManyAttempts", { seconds: waitSeconds(tried.retryAt!) }), title);
    else if (!tried.ok) refusePassword("current", t("settings.incorrectPassword"), title);
    return tried.ok;
  };

  const handleSetPassword = async () => {
    const title = hasPassword ? t("settings.passwordNotChanged") : t("settings.passwordNotSet");
    setPasswordError(null);
    setPasswordBusy(true);
    try {
      const deviceSet = await hasDeviceSet();
      // The current one first, as stored (another tab may have set or changed it): nothing changes for someone who
      // does not know it.
      const storedHash = followStored().lockScreen.passwordHash;
      if (storedHash && !(await currentPasswordAccepted(storedHash, title))) return;
      if (newPassword.length < lockPasswordMin(deviceSet)) {
        refusePassword("new", deviceSet ? t("devices.password.keep") : t("settings.passwordTooShort"), title);
        return;
      }
      if (newPassword !== confirmPassword) {
        refusePassword("confirm", t("settings.passwordMismatch"), title);
        return;
      }

      const hash = await hashPassword(newPassword);
      updateLockScreen({
        enabled: true,
        passwordHash: hash,
      });
      // A profile on several devices: a pull proves this password now, so its verifier is made again while it is typed (WISP 06).
      let verifierFailed = false;
      if (deviceSet) await engine.call("deviceHandoffVerifier", { password: newPassword, current: storedHash ? currentPassword : undefined }).catch(() => { verifierFailed = true; });

      setLockEnabled(true);
      setNewPassword("");
      setConfirmPassword("");
      setCurrentPassword("");
      closePasswordFormTo(hasPassword ? "edit" : "lock");
      // The lock changed, and a pull would still need a proof that could not be made: said, not hidden.
      if (verifierFailed) notice.show(t("devices.handoff.verifierFailed"));
      else notice.show(storedHash ? t("settings.passwordChanged") : t("settings.passwordSet"), { tone: "success" });
    } finally {
      setPasswordBusy(false);
    }
  };

  const handleRemovePassword = async () => {
    const title = t("settings.passwordNotRemoved");
    setPasswordError(null);
    setPasswordBusy(true);
    try {
      if (await hasDeviceSet()) {
        notice.show(t("devices.password.keep"), { title });
        return;
      }
      const storedHash = followStored().lockScreen.passwordHash;
      if (storedHash && !(await currentPasswordAccepted(storedHash, title))) return;

      updateLockScreen({
        enabled: false,
        passwordHash: null,
      });

      setLockEnabled(false);
      setCurrentPassword("");
      closePasswordFormTo("lock");
      notice.show(t("settings.passwordRemoved"), { tone: "success" });
    } finally {
      setPasswordBusy(false);
    }
  };

  const field = "w-full min-w-0 px-3 py-2 min-h-10 bg-input-bg border border-field-border rounded-lg text-text-primary placeholder-text-muted focus:outline-none focus:ring-2 focus:ring-accent transition-colors";
  const lockOn = lockEnabled && hasPassword;
  const systemOn = settings.notifications.systemEnabled && noticePermission === "granted";
  const systemSettings = noticeSettings();
  const deniedHint = { macos: "settings.noticesDeniedMac", windows: "settings.noticesDeniedWindows", android: "settings.noticesDeniedSystem", system: "settings.noticesDeniedSystem",
    extension: "settings.noticesDeniedExtension", web: "settings.noticesDenied" } as const;
  const closePasswordForm = () => { closePasswordFormTo(hasPassword ? "edit" : "lock"); setCurrentPassword(""); setNewPassword(""); setConfirmPassword(""); setPasswordError(null); };
  /** One of the password fields, wired to its error: `aria-invalid`, `aria-describedby`, and the line under it. */
  const passwordField = (which: PasswordField, label: string, value: string, change: (value: string) => void) => {
    const error = passwordError?.field === which ? passwordError.text : null;
    const errorId = `${passwordId}-${which}-error`;
    return (
      <div>
        <label className="block text-sm text-text-secondary">
          {label}
          <input ref={passwordInputs[which]} id={`${passwordId}-${which}`} type="password" value={value} data-testid={`settings-password-${which}`}
            // Not "new-password": that is what makes Safari offer "Use Strong Password?", a generated password nobody
            // remembers for a lock typed by hand on every unlock. The current one may still come from a password manager.
            autoComplete={which === "current" ? "current-password" : "off"}
            aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
            onChange={(e) => { change(e.target.value); if (passwordError?.field === which) setPasswordError(null); }}
            className={`${field} mt-1 aria-invalid:border-danger aria-invalid:focus:ring-danger`} />
        </label>
        <FieldError id={errorId} testId={`settings-password-${which}-error`}>{error}</FieldError>
      </div>
    );
  };
  const deleteChats = () => {
    if (anyChatOnCall()) return;
    // A call that only rings in holds no chat back: it is declined before its chat goes (lib/chatsOnCall.ts).
    declineAllRingsIn();
    // What plays on from one of them (the now-playing bar) stops with it, as with a chat deleted from the chat list.
    // And their notifications, as one chat's go with it.
    for (const session of listSessions()) { stopPlayingFrom(chatPath(session.id), false); forgetChatNotices(session.id, chatPath(session.id)); }
    deleteAllSessions();
    // Confirm goes and Delete comes back off (no chat left): the focus goes on to the next row's button.
    focusDataButton.current = confirmClearData ? "clearCancel" : "clear";
    setConfirmDeleteChats(false);
    setChatCount(0);
    setStorageInfo(getStorageUsage());
    window.dispatchEvent(new Event("session-updated"));
    notice.show(t("settings.chatsDeleted"), { tone: "success" });
  };
  // Clear all data takes from a moment to some seconds (the peer takes back what it can first): the confirm stays open
  // and busy until it is done, and says so only then. Refused part way: said, with the confirm there to try again.
  const clearData = async () => {
    setClearState("clearing");
    try {
      await clearAllData();
    } catch {
      setClearState("failed");
      return;
    }
    setClearState("cleared");
    setStorageInfo(getStorageUsage());
    // The running peer still holds what was just deleted; start it over.
    window.location.replace(window.location.pathname);
  };

  // The page's floating card, over the menu, a section or the whole page alike.
  const overlay = <Toast toast={notice.toast} onDismiss={notice.dismiss} place="page" testId="settings-notice" />;

  // First while there is something to install (the web app only): it goes once installed.
  const installApp = canInstall(install) && (
    <Section title={t("pwa.installTitle")}>
      <Row label={t(install === "ios" ? "pwa.iosLabel" : install === "dock" ? "pwa.dockLabel" : "pwa.installLabel")}
        hint={t(install === "ios" ? "pwa.iosHint" : install === "dock" ? "pwa.dockHint" : "pwa.installHint")}>
        <Button variant="primary" data-testid="install-app" onClick={startInstall}>{t("pwa.install")}</Button>
      </Row>
    </Section>
  );

  // What this device has: the options it lacks are not offered, nor found by the search.
  const has = (needs: SettingNeeds) => needs === "profiles" ? canSwitch : needs === "updates" ? update.supported
    : needs === "wake" ? canWake : needs === "wakeOn" ? canWake && wakeOnline.shared : needs === "translate" ? translateOffered()
    : needs === "android" ? androidApp() : needs === "hyperdhtRelay" ? hyperdhtRelay : hasMediaDevices();
  const shown = (id: SettingsSection) => id !== "media" || hasMediaDevices();
  // "Password" found by the search opens the lock's password form: to set one when there is none (no row of its own then).
  // On a wider page the result picked leaves with the search's list, and the focus with it: its section's title takes it,
  // as a phone's section screen gives it to its own (the password form's first field takes it first, when it opens).
  const [foundIn, setFoundIn] = useState<{ section: SettingsSection } | null>(null);
  const found = (entry: SettingEntry) => {
    // "Switch profile" opens the switcher itself, where it is (a phone's tab bar, a wide screen's account bar): no section
    // holds it. The search stays as it was under it, and its result takes the focus back when it closes.
    if (entry.opens === "profileSwitcher") {
      openProfileSwitcher();
      return true;
    }
    if (entry.opens === "passwordForm" && !showPasswordForm) openPasswordForm();
    else foundOption.current = entry.label;
    if (!isMobile) setFoundIn({ section: entry.section });
    return false;
  };
  useLayoutEffect(() => {
    if (!foundIn || !focusLost()) return;
    const title = document.querySelector<HTMLElement>(`#settings-section-${foundIn.section} h2`);
    if (!title) return;
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
  }, [foundIn]);

  if (isMobile && !section) {
    // A phone: the menu of sections, each opened on a screen of its own, under the profile's own line.
    const scheme = t(`settings.colorSchemes.${settings.colorScheme}` as const);
    const language = LANGUAGE_OPTIONS.find((option) => option.value === settings.language)?.native;
    const summary: Partial<Record<SettingsSection, ReactNode>> = {
      // The one summary in the user's own words, which may run long without a space: cut. The app's own wrap (LinkRow).
      profile: settings.defaultNickname ? <span className="block truncate">{settings.defaultNickname}</span> : undefined,
      appearance: listText([scheme, language].filter((item): item is string => !!item), t),
      notifications: t("settings.notificationsHint"),
      media: t("settings.mediaHint"),
      privacy: t("settings.privacyHint"),
      network: t("settings.networkHint"),
      storage: desktopUsed ? formatBytes(desktopUsed.total, t) : formatBytes(estimate?.used ?? storageInfo.used, t),
      about: update.update ? t(update.update.replaced ? "updates.replaced" : "updates.available", { version: update.update.version }) : `${t("settings.version")} ${appVersion}`,
    };
    // What the mark on the Settings tab's picture is about (lib/needsYou): messages waiting in another profile, found
    // in the switcher. Seen there: it goes once that profile is opened.
    const others = !canSwitch ? undefined : glances.othersFresh ? t("profileSwitcher.othersNewLine") : glances.othersUnread ? t("profileSwitcher.othersUnreadLine") : undefined;
    const needs: NeedsYou[] = others ? [{ id: "profiles:others", text: others, clears: "seen", show: openProfileSwitcher }] : [];
    return (
      <Page title={t("settings.title")} width="md" testId="settings-page" overlay={overlay}>
        {installApp}
        <SettingsMenu summary={summary} shown={shown} has={has} onFound={found} onOpen={(id) => {
          const option = foundOption.current;
          foundOption.current = null;
          nav.open(settingsPath(id), option ? { option } : undefined);
        }} top={<>
          <NeedsYouList items={needs} />
          <div className="bg-surface rounded-xl divide-y divide-border">
            {/* A phone has no account bar, and Profile no tab of its own (the bar is full): this is the way there. */}
            <LinkRow testId="settings-profile-link" leading={<ProfileBadge entry={profile} size={36} avatar={myAvatar} />}
              label={<span dir="auto" className="inline-block max-w-full truncate align-top">{profile.name}</span>} hint={t("settings.profileLinkHint")} onClick={() => nav.open("/profile")} />
            {/* The account switcher, where a phone's tab bar holds it (holding Settings opens it too). */}
            {canSwitch && (
              <LinkRow testId="settings-profile-switch" label={<span className="inline-flex items-center gap-2">{t("profileSwitcher.title")}{others && <NeedsYouDot />}</span>}
                hint={others ?? t("profileSwitcher.holdHint")}
                value={listProfiles().length > 1 ? listProfiles().length : undefined} onClick={openProfileSwitcher} />
            )}
          </div>
        </>} />
      </Page>
    );
  }

  const groups = (<>
      <SettingsGroup id="profile" view={view}>
      <Section title={t("settings.profile")}>
        {/* WISP 04 § Checking other profiles: reads only; on for Desktop, off for the web and the extension unless turned on. */}
        {canSwitch && (
          <Row label={t("settings.profilePeek")} hint={t("settings.profilePeekHint")} info={t("settings.profilePeekInfo")} testId="settings-profile-peek-row">
            <Switch testId="settings-profile-peek" label={t("settings.profilePeek")} checked={peekOn} onChange={(on) => updateProfilePeek({ enabled: on })} />
          </Row>
        )}
        {canSwitch && peekOn && (
          <Row label={t("settings.profilePeekNotify")} hint={t("settings.profilePeekNotifyHint")} testId="settings-profile-peek-notify-row">
            <Switch testId="settings-profile-peek-notify" label={t("settings.profilePeekNotify")} checked={peekNotifies(settings)} onChange={(on) => updateProfilePeek({ notify: on })} />
          </Row>
        )}
        <Field label={t("settings.defaultNickname")} hint={t("settings.defaultNicknameHint")} htmlFor="settings-nickname">
          <InputGroup>
            <input id="settings-nickname" type="text" {...nickname.field}
              placeholder={t("settings.nicknamePlaceholder")} className={field} />
            {nickname.secret && <SecretGuardDialog {...nickname.secret} />}
            <button onClick={randomizeNickname} title={t("settings.randomizeName")} aria-label={t("settings.randomizeName")}
              className="tap-target grid place-items-center w-10 h-10 shrink-0 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-alt transition-colors cursor-pointer">
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </button>
          </InputGroup>
        </Field>
      </Section>
      </SettingsGroup>

      <SettingsGroup id="appearance" view={view}>
      <Section title={t("settings.appearance")}>
        <Row label={t("settings.colorTheme")}>
          <ColorSwatches label={t("settings.colorTheme")} testIdPrefix="settings-theme" />
        </Row>
        <Row label={t("settings.colorScheme")}>
          <div role="group" aria-label={t("settings.colorScheme")} className="flex flex-wrap gap-1 bg-surface-alt rounded-lg p-1">
            {COLOR_SCHEME_OPTIONS.map((option) => (
              <button key={option.value} onClick={() => handleColorSchemeChange(option.value)} aria-pressed={settings.colorScheme === option.value}
                className={`tap-target flex items-center gap-1 px-3 min-h-8 rounded-md text-sm whitespace-nowrap transition-colors cursor-pointer ${settings.colorScheme === option.value ? `bg-accent text-on-accent ${chosenInForcedColors}` : "text-text-secondary hover:text-text-primary"}`}>
                {option.value === "light" && (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                    <circle cx="12" cy="12" r="5" strokeWidth="2" />
                    <path strokeWidth="2" strokeLinecap="round" d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" />
                  </svg>
                )}
                {option.value === "dark" && (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                    <path strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
                  </svg>
                )}
                {option.value === "system" && (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                    <path strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                  </svg>
                )}
                {t(`settings.colorSchemes.${option.value}` as const)}
              </button>
            ))}
          </div>
        </Row>
        <Row label={t("settings.chatListDensity")}>
          <div role="group" aria-label={t("settings.chatListDensity")} data-testid="chat-list-density" className="flex flex-wrap gap-1 bg-surface-alt rounded-lg p-1">
            {(["compact", "comfortable"] as const).map((density) => (
              <button key={density} onClick={() => updateChatListDensity(density)} aria-pressed={settings.chatListDensity === density} data-density={density}
                className={`tap-target px-3 min-h-8 rounded-md text-sm whitespace-nowrap transition-colors cursor-pointer ${settings.chatListDensity === density ? `bg-accent text-on-accent ${chosenInForcedColors}` : "text-text-secondary hover:text-text-primary"}`}>
                {t(`settings.chatListDensities.${density}` as const)}
              </button>
            ))}
          </div>
        </Row>
        <TextSizeSetting />
        <div ref={languageRow}>
        <Row label={t("settings.language")}
          hint={languageNotLoaded ? (
            // A new version found: a deploy replaced this build, whose language files are gone from the server, so asking
            // again never brings them. Its Reload is offered here, where a phone shows no update banner.
            update.update?.apply === "reload" ? (
              <span role="status" data-testid="settings-language-not-loaded">
                {t("settings.languageNeedsUpdate", { language: chosenLanguageName })} {t("updates.applyHint")}{" "}
                <button type="button" onClick={() => void update.install()} aria-busy={update.stage === "installing" || undefined}
                  className="underline text-accent cursor-pointer">{t("updates.reload")}</button>
              </span>
            ) : (
              <span role="status" data-testid="settings-language-not-loaded">
                {t("settings.languageNotLoaded", { language: chosenLanguageName })}{" "}
                <button type="button" onClick={retryLanguage} className="underline text-accent cursor-pointer">{t("settings.languageRetry")}</button>
                {/* Asked for again in vain: an older Chromium keeps the failed file for the page's life, so only a reload
                    brings it, and only into a page the server answers for (with no connection, a line under it says so). */}
                {languageFailedAgain && (
                  <>{" "}<ReloadButton inline testId="settings-language-reload" className="underline text-accent cursor-pointer aria-disabled:opacity-60 aria-disabled:cursor-not-allowed" noteClassName="block mt-1" /></>
                )}
              </span>
            )
          ) : undefined}>
          <Select fit aria-label={t("settings.language")} data-testid="settings-language" value={settings.language} onChange={handleLanguageChange}
            options={LANGUAGE_OPTIONS.map((option) => ({ value: option.value, label: option.native, description: option.label === option.native ? undefined : option.label }))} />
        </Row>
        </div>
        {translateOffered() && <TranslateSettings />}
        <Row label={t("settings.reduceMotion")} hint={t("settings.reduceMotionHint")}>
          <Switch testId="settings-reduce-motion" label={t("settings.reduceMotion")} checked={settings.reduceMotion} onChange={(on) => updateReduceMotion(on)} />
        </Row>
      </Section>
      </SettingsGroup>

      <SettingsGroup id="notifications" view={view}>
      <Section title={t("settings.notifications")}>
        <Row label={t("settings.notificationSounds")} hint={t("settings.notificationSoundsDescription")}>
          <Switch testId="settings-sounds" label={t("settings.notificationSounds")} checked={settings.notifications.soundEnabled} onChange={(on) => updateNotifications({ soundEnabled: on })} />
        </Row>
        {CUE_CATEGORIES.map((category) => {
          const name = t(`settings.cues.${category}` as const), off = !settings.notifications.soundEnabled;
          return (
            <Row key={category} label={name} hint={t(`settings.cues.${category}Hint` as const)} testId={`settings-cues-${category}-row`}>
              {/* On a touch screen a tap lands on 44 px around it: up to the switch's own area at its end, so further on its start side. */}
              <button type="button" data-testid={`settings-cues-${category}-preview`} disabled={off} onClick={() => playSound(CATEGORY_PREVIEW[category], { kind: "preview" })}
                aria-label={t("settings.cues.preview", { name })} title={t("settings.cues.preview", { name })}
                className="relative before:absolute before:content-[''] touch:before:-inset-y-1.5 touch:before:-start-3.5 touch:before:end-0 grid place-items-center w-8 h-8 rounded-full text-text-secondary hover:text-accent hover:bg-surface-hover transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>
              </button>
              <Switch testId={`settings-cues-${category}`} label={name} disabled={off} checked={categoryOn(category, { ...settings.notifications, soundEnabled: true })}
                onChange={(on) => updateNotifications({ cues: { ...DEFAULT_CUES, ...settings.notifications.cues, [category]: on } })} />
            </Row>
          );
        })}
        {/* The extension's peer shows them with every Ghostly tab closed too (apps/extension/src/attentionNotices.ts). */}
        <Row label={t("settings.systemNotifications")} testId="settings-system-notifications-row"
          hint={<span role="status">{noticePermission === "denied" ? t(deniedHint[noticePlace()])
            : noticePermission === "unavailable" ? t("settings.noticesUnavailable") : noticePermission === "misplaced" ? t("settings.noticesMisplaced")
            : t(noticePlace() === "extension" ? "settings.noticesRunningExtension" : "settings.noticesRunning")}</span>}>
          {noticePermission === "denied" && systemSettings && (
            <Button data-testid="settings-notification-settings" onClick={() => void openNoticeSettings()}>{t("settings.noticesOpenSettings")}</Button>
          )}
          <Switch testId="settings-system-notifications" label={t("settings.systemNotifications")} checked={systemOn} busy={requestingNotice} onChange={() => void toggleNotices()} />
        </Row>
        {canWake && (
          <Row label={t("pwa.wake")} testId="settings-wake-row" info={t("pwa.wakeInfo")}
            hint={<span role="status" id={wakeHintId} data-testid="settings-wake-hint">{wakeErrorLine || (wakeNoPush ? t("pwa.wakeNoPushService") : wakeAway ? (wakeAwayDevice ? t("pwa.wakeAway", { device: wakeAwayDevice }) : t("pwa.wakeAwayUnnamed")) : t(wakeOn ? "pwa.wakeOnHint" : "pwa.wakeHint"))}</span>}>
            {wakeOn && <Button data-testid="settings-wake-rotate" loading={wakeBusy} onClick={() => void changeWake(true)}>{t("pwa.wakeRotate")}</Button>}
            {wakeNoPush && <Button data-testid="settings-wake-retry" loading={wakeBusy} onClick={() => void changeWake(true)}>{t("pwa.wakeTryAgain")}</Button>}
            <Switch testId="settings-wake" label={t("pwa.wake")} checked={wakeOn} busy={wakeBusy} unavailable={wakeNoPush} describedBy={wakeNoPush ? wakeHintId : undefined} onChange={(on) => void changeWake(on)} />
          </Row>
        )}
        {canWake && wakeOnline.shared && (
          <Row label={t("pwa.wakeOnline")} testId="settings-wake-online-row" info={t("pwa.wakeOnlineInfo")}
            hint={<span role="status">{wakeOnlineError ? problemLine(wakeOnlineError.cause, t) : t("pwa.wakeOnlineHint")}</span>}>
            <Switch testId="settings-wake-online" label={t("pwa.wakeOnline")} checked={wakeOnline.on} onChange={(on) => void changeWakeOnline(on)} />
          </Row>
        )}
        {!canWake && pushUnavailable() && (
          <Row label={t("pwa.wake")} testId="settings-wake-unavailable" hint={<span role="status">{t("pwa.wakeUnavailable")}</span>} />
        )}
        {androidApp() && <StayConnectedRow />}
      </Section>
      </SettingsGroup>

      <SettingsGroup id="media" view={view}>
      <MediaSettings />
      </SettingsGroup>

      <SettingsGroup id="privacy" view={view}>
      <Section title={t("settings.security")}>
        <Row label={t("settings.linkPreviews")} hint={t("settings.linkPreviewsHint")} info={t("settings.linkPreviewsInfo")} testId="settings-link-previews-row">
          <Switch testId="settings-link-previews" label={t("settings.linkPreviews")} checked={settings.linkPreviews} onChange={(on) => updateLinkPreviews(on)} />
        </Row>
        <Row label={t("settings.sendTyping")} hint={t("settings.sendTypingHint")} testId="settings-send-typing-row">
          <Switch testId="settings-send-typing" label={t("settings.sendTyping")} checked={sendTyping} onChange={(on) => void setSendTyping(on).catch(() => {})} />
        </Row>
        <Row label={t("settings.sharePresence")} hint={t("settings.sharePresenceHint")} testId="settings-share-presence-row">
          <Switch testId="settings-share-presence" label={t("settings.sharePresence")} checked={sharePresence} onChange={(on) => void setSharePresence(on).catch(() => {})} />
        </Row>
        <Row label={t("settings.publicProfiles")} hint={t("settings.publicProfilesHint")} info={t("settings.publicProfilesInfo")} testId="settings-public-profiles-row">
          <Switch testId="settings-public-profiles" label={t("settings.publicProfiles")} checked={loadPublicProfiles} onChange={(on) => void setLoadPublicProfiles(on).catch(() => {})} />
        </Row>
        <Row label={t("settings.lockScreen")} hint={t("settings.lockScreenDescription")}>
          {lockOn && (
            <Button data-testid="settings-lock-now" onClick={() => { lock(); nav.home(); }} className="inline-flex items-center gap-2">
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
              {t("settings.lockNow")}
            </Button>
          )}
          <Switch ref={lockSwitch} testId="settings-lock" label={t("settings.lockScreen")} checked={lockOn} onChange={() => void handleLockToggle()} />
        </Row>
        {hasPassword && (
          <Row label={t("settings.timeout")}>
            <Select fit aria-label={t("settings.timeout")} data-testid="settings-timeout" value={String(timeoutMinutes)} onChange={(v) => handleTimeoutChange(Number(v))}
              options={([1, 5, 15, 30, 60] as const).map((m) => ({ value: String(m), label: t(`settings.timeoutOptions.${m}`) }))} />
          </Row>
        )}
        {hasPassword && (
          <Row label={t("settings.password")}>
            <Button ref={passwordEdit} data-testid="settings-password-edit" aria-expanded={showPasswordForm} onClick={() => (showPasswordForm ? closePasswordForm() : openPasswordForm())}>
              {showPasswordForm ? t("common.close") : t("settings.passwordEdit")}
            </Button>
          </Row>
        )}
        {showPasswordForm && (
          // A form: Enter in any of its fields sets or changes the password, with the button's checks (Remove stays a click).
          <Block testId="settings-password-form" onSubmit={() => { if (!passwordBusy) void handleSetPassword(); }}>
            {hasPassword && passwordField("current", t("settings.currentPassword"), currentPassword, setCurrentPassword)}
            <FieldGrid>
              {passwordField("new", t("settings.newPassword"), newPassword, setNewPassword)}
              {passwordField("confirm", t("settings.confirmPassword"), confirmPassword, setConfirmPassword)}
            </FieldGrid>
            <ButtonGroup>
              <Button type="submit" variant="primary" disabled={passwordBusy}>
                {hasPassword ? t("settings.changePassword") : t("settings.setPassword")}
              </Button>
              {hasPassword && <Button variant="danger" disabled={passwordBusy} onClick={() => void handleRemovePassword()}>{t("settings.removePassword")}</Button>}
              {!hasPassword && <Button onClick={closePasswordForm}>{t("common.cancel")}</Button>}
            </ButtonGroup>
          </Block>
        )}
      </Section>
      <ProtectedPaymentsSettings />
      <BlockedContacts />
      </SettingsGroup>

      {/* How this client reaches the network, and how it checks contacts' domain proofs (once Settings → Advanced). */}
      <SettingsGroup id="network" view={view}>
        <NetworkSettings />
        <DomainProofSettings />
      </SettingsGroup>

      <SettingsGroup id="storage" view={view}>
      <Section title={t("settings.data")}>
        <Row label={t("settings.storageUsed")} testId="settings-storage-used"
          value={desktopUsed ? formatBytes(desktopUsed.total, t) : estimate ? t("settings.storageOf", { used: formatBytes(estimate.used, t), quota: formatBytes(estimate.quota, t) }) : formatBytes(storageInfo.used, t)}
          info={desktopUsed ? <span data-testid="settings-storage-parts">
            {desktopUsed.parts.map((part) => <span key={part.key} className="block">{t(`settings.storageParts.${part.key}`, { size: formatBytes(part.bytes, t), count: part.count ?? 0 })}</span>)}
            <span className="block mt-1">{t("settings.storagePartsNote")}</span>
          </span> : undefined} />
        {protection && (
          <Row label={t("settings.storageDevice")} testId="settings-storage-protection"
            value={<span data-testid="settings-storage-state" data-state={protection}>{t(`settings.storageState.${protection}`)}</span>}
            hint={<span role="status">{t(`settings.storageHint.${protection}`)}</span>}
            info={protection === "protected" ? t("settings.storageInfo.protected")
              : <>{t("settings.storageInfo.unprotected")}{(isAppleMobile() || isMacSafari()) && <> {t("settings.storageInfo.safari")}</>}</>}>
            {/* Firefox answers with a prompt, so there the person asks; the others answer by themselves, asked already. */}
            {protection === "unprotected" && browserPrompts() && (
              <Button data-testid="settings-storage-protect" disabled={protecting}
                onClick={() => { setProtecting(true); void requestPersist().finally(() => setProtecting(false)); }}>{t("settings.storageProtect")}</Button>
            )}
          </Row>
        )}
        <ForkRows forks={devices?.forks} keptAt={devices?.forkKeptAt} />
        <GroupDownloadsRow />
        <Row label={t("sidebar.deleteAllChats")} hint={!confirmDeleteChats ? t("settings.deleteAllChatsHint") : chatsOnCall ? t("settings.deleteAllChatsCallOn") : t("settings.deleteAllChatsConfirm", { count: chatCount })}>
          {confirmDeleteChats ? <>
            <Button variant="danger" data-testid="delete-all-chats-confirm" disabled={chatsOnCall} onClick={deleteChats}>{t("common.confirm")}</Button>
            <Button ref={dataButtons.deleteChatsCancel} onClick={() => confirmData("deleteChats", false)}>{t("common.cancel")}</Button>
          </> : (
            <Button ref={dataButtons.deleteChats} variant="danger" data-testid="delete-all-chats" disabled={chatCount === 0} onClick={() => confirmData("deleteChats", true)}>{t("common.delete")}</Button>
          )}
        </Row>
        <Row label={t("settings.clearAllData")} hint={t("settings.clearAllDataDescription")} info={t("settings.clearAllDataInfo")}>
          {!confirmClearData && <Button ref={dataButtons.clear} variant="danger" data-testid="clear-all-data" onClick={() => confirmData("clear", true)}>{t("settings.clear")}</Button>}
        </Row>
        {confirmClearData && (
          // What goes, in plain lines, and what stays; why and what the network keeps is behind the row's ⓘ.
          <Block testId="clear-all-data-list">
            <div className="space-y-2 text-sm" role="group" aria-label={t("settings.clearAllData")}>
              <p className="font-semibold text-text-primary">{t("settings.clearAllDataConfirm")}</p>
              <ul className="list-disc ps-5 space-y-0.5 text-text-secondary">
                {CLEAR_ITEMS.map((item) => <li key={item} data-item={item}>{t(`settings.clearAllDataItems.${item}`)}</li>)}
                {appsOn && <li data-item="appsData">{t("settings.clearAllDataItems.appsData")}</li>}
              </ul>
              <p className="text-xs text-text-muted">{t("settings.clearAllDataKeeps")}</p>
              {/* There from the confirm's opening, so its words are read when they come; the result is the reload. */}
              <p role="status" className="text-sm text-text-secondary" data-testid="clear-all-data-status">
                {clearState === "clearing" ? t("settings.clearingData") : clearState === "cleared" ? t("settings.dataCleared") : ""}
              </p>
              {clearState === "failed" && <p role="alert" className="text-sm text-danger-ink" data-testid="clear-all-data-error">{t("settings.clearAllDataFailed")}</p>}
              <ButtonGroup>
                <Button ref={dataButtons.clearCancel} disabled={clearing} onClick={() => confirmData("clear", false)}>{t("common.cancel")}</Button>
                <Button variant="danger" data-testid="clear-all-data-confirm" loading={clearing} onClick={() => void clearData()}>{t("settings.clearAllData")}</Button>
              </ButtonGroup>
            </div>
          </Block>
        )}
      </Section>
      </SettingsGroup>

      <SettingsGroup id="about" view={view}>
      <Section title={t("settings.about")}>
        <Row label={t("settings.version")} value={<span className="font-mono">{appVersion}</span>} testId="settings-about-version" />
        <StartTimesRow />
        <Row label={t("settings.website")} value={
          <a {...externalLinkProps(APP_WEBSITE)} className="tap-target inline-flex items-center gap-1 min-h-10 text-accent hover:text-accent-hover transition-colors">
            GitHub
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
            </svg>
          </a>
        } />
        <Row label={t("settings.license")} value={APP_LICENSE} />
      </Section>

      {update.supported && (
        <Section title={t("updates.title")}>
          <Row label={t("updates.auto")} hint={t("updates.autoDescription")}>
            <Switch label={t("updates.auto")} checked={settings.checkForUpdates} onChange={(on) => updateCheckForUpdates(on)} />
          </Row>
          <div ref={updateRow}>
          <Row
            label={<span data-testid="update-status">
              {update.update
                ? t(update.update.replaced ? "updates.replaced" : "updates.available", { version: update.update.version })
                : update.error
                  ? t("updates.failed")
                  : update.lastCheckedAt
                    ? t("updates.upToDate")
                    : `${t("settings.version")} ${appVersion}`}
            </span>}
            // Why it failed behind the ⓘ: the reason in words, then what the updater said, as it said it.
            info={!update.update && update.error ? <>
              <span className="block" data-testid="update-failure">{t(`updates.why.${updateFailure(update.error)}` as const)}</span>
              <span className="block mt-1.5 text-text-muted">{t("updates.errorDetails")}</span>
              <code className="block font-mono text-[11px] break-all" data-testid="update-error">{update.error}</code>
            </> : undefined}
            hint={update.lastCheckedAt ? t("updates.lastChecked", { when: formatAt(update.lastCheckedAt, { timeStyle: "medium" }, t.language) }) : undefined}>
            {update.update && update.update.apply === "manual" ? (
              <a {...externalLinkProps(update.downloadUrl)} data-update-action className="px-4 py-2 min-h-10 inline-flex items-center rounded-lg text-sm transition-colors bg-accent forced-colors:border forced-colors:border-[color:ButtonText] hover:bg-accent-hover text-on-accent font-semibold">
                {t("updates.download")}
              </a>
            ) : update.update ? (
              <Button variant="primary" onClick={() => void update.install()} loading={update.stage === "installing"}>
                {update.stage === "installing" ? t("updates.installing") : t(update.update.apply === "restart" ? "updates.restart" : "updates.reload")}
              </Button>
            ) : (
              <Button onClick={() => void update.check()} loading={update.stage === "checking"}>
                {update.stage === "checking" ? t("updates.checking") : t("updates.checkNow")}
              </Button>
            )}
          </Row>
          </div>
        </Section>
      )}
      </SettingsGroup>
  </>);

  // A phone: one section on a screen of its own; its header's Back goes up to the menu. A wider screen: every section on
  // one page, and the index beside it once the column has room for both (its search above the page until then).
  // One tree for both, the sections at the same place in it: a phone turned on its side (or back) across 768px keeps
  // the field being typed in, with its text, its focus and the keyboard.
  const own = isMobile && section;
  return (
    <Page title={t(own ? SECTION_TITLE[own] : "settings.title")} width={own ? "md" : "xl"} testId={own ? `settings-${own}-page` : "settings-page"} overlay={overlay}>
      <div className={own ? "contents" : "@3xl/page:grid @3xl/page:grid-cols-[12rem_minmax(0,42rem)] @3xl/page:justify-center @3xl/page:gap-8"}>
        {!own && (
          <aside className="hidden @3xl/page:block sticky top-0 self-start">
            <SettingsIndex active={inView} shown={shown} has={has} onFound={found} onPick={pick} />
          </aside>
        )}
        <div ref={content} className={own ? "contents" : "max-w-2xl mx-auto w-full min-w-0 space-y-6"}>
          {/* Too narrow for the index: its search, above the page. */}
          {!own && (
            <div className="@3xl/page:hidden">
              <SettingsSearch has={has} onFound={found} onPick={pick} />
            </div>
          )}
          {!own && installApp}
          {groups}
        </div>
      </div>
    </Page>
  );
}
