import { takedownText, type AppOpener } from "../../ui/src/lib/apps/open";
import { appErrorText } from "../../ui/src/lib/apps/errors";
import { idbPickStore, linkedFilesDatabase, pickSheetText, webLinkedFiles } from "../../ui/src/lib/apps/webFiles";
import { webOpener } from "../../ui/src/lib/apps/webOpener";
import { nameInChat } from "../../ui/src/lib/apps/nameInChat";
import { servicesPlatform, type LinkedFilesHost } from "../../ui/src/lib/platform";
import { profileDatabase } from "../../ui/src/lib/profileData";
import { activeProfileId } from "../../ui/src/lib/profiles";
import type { Translate } from "../../ui/src/locales/translate";
import "../../ui/src/components/apps/ChatAppPanel";

/**
 * Instantiates the web Mini-Apps runner, sandbox broker, and linked-files host on first demand
 * (opening an app or forgetting an uninstalled app's picked files). Imports `ChatAppPanel` alongside
 * `webOpener` so opening an app in a 1:1 chat renders its header/modal chrome synchronously when
 * `setChatApp` fires, preserving focus capture of the button that opened it.
 */
export function createWebAppsRuntime(profileTranslator: () => Translate): { linkedFiles: LinkedFilesHost; open: AppOpener } {
  const linkedFiles = webLinkedFiles({
    text: () => pickSheetText(profileTranslator()),
    store: idbPickStore(() => linkedFilesDatabase(profileDatabase(activeProfileId()))),
  });
  const open = webOpener({
    apps: () => servicesPlatform?.apps,
    nameIn: nameInChat,
    closeLabel: () => profileTranslator()("common.close"),
    stoppedLabel: (title, takedown) => takedownText(title, takedown, profileTranslator()),
    openAgainLabel: () => profileTranslator()("apps.view.openAgain"),
    errorText: (error) => appErrorText(error, profileTranslator()),
    linkedFiles,
  });
  return { linkedFiles, open };
}
