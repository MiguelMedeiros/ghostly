import { useCallback, useEffect, useRef, useState } from "react";
import { useSettings } from "../contexts/SettingsContext";
import { cleanOwnName, fitsOwnName } from "../lib/ownName";
import { findSecret, type SecretFinding } from "../lib/parse/secrets";
import { useFittedNameField } from "./useGroupNameField";

/**
 * The "Name in chats" field of Profile and Settings: it shows what is typed, a space between two words included, while
 * each keystroke saves the name cleaned (`cleanOwnName`), as contacts get it; on blur it shows what was saved. Spread
 * `field` on the input: value, ref and handlers.
 *
 * A name that looks like a secret (`findSecret`: a pasted nsec fits in 64 characters) is not saved, so not sent, until
 * `secret` is answered, as a status asks before it goes out: Cancel keeps the name saved before, Send anyway saves it.
 */
export function useOwnNameField() {
  const { settings, updateDefaultNickname } = useSettings();
  const saved = settings.defaultNickname;
  const [draft, setDraft] = useState(saved);
  const [asking, setAsking] = useState<{ finding: SecretFinding; name: string } | null>(null);
  // The one name the person said to send anyway: typing on past it does not ask again for the same text.
  const allowed = useRef<string | null>(null);
  // Changed elsewhere (↻, the other field, another tab): shown, unless it is what is being typed, cleaned. Only then is
  // it set: a page holding the field drew once more for every key typed.
  useEffect(() => { if (!asking && cleanOwnName(draft) !== saved) setDraft(saved); }, [asking, draft, saved]);
  const change = useCallback((value: string) => {
    setDraft(value);
    const name = cleanOwnName(value);
    const finding = name === allowed.current ? null : findSecret(name);
    if (finding) { setAsking({ finding, name }); return; }
    updateDefaultNickname(value);
  }, [updateDefaultNickname]);
  const fitted = useFittedNameField(draft, change, fitsOwnName);
  const secret = asking && {
    finding: asking.finding,
    onCancel: () => { setAsking(null); setDraft(saved); },
    onConfirm: () => { allowed.current = asking.name; setAsking(null); updateDefaultNickname(asking.name); },
  };
  return { field: { value: draft, ...fitted, onBlur: () => { if (!asking) setDraft(saved); } }, secret };
}
