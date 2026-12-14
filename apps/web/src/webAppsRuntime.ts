import { takedownText, type AppOpener } from "../../ui/src/lib/apps/open";
import { appErrorText } from "../../ui/src/lib/apps/errors";
import { idbPickStore, linkedFilesDatabase, linkedFilesTabs, pickSheetText, webLinkedFiles } from "../../ui/src/lib/apps/webFiles";
import { webOpener } from "../../ui/src/lib/apps/webOpener";
import { nameInChat } from "../../ui/src/lib/apps/nameInChat";
import { servicesPlatform, type LinkedFilesHost } from "../../ui/src/lib/platform";
import { profileDatabase } from "../../ui/src/lib/profileData";
import { activeProfileId } from "../../ui/src/lib/profiles";
import type { Translate } from "../../ui/src/locales/translate";
import "../../ui/src/components/apps/ChatAppPanel";

/**
 * Instantiates the web Mini-Apps runner, sandbox broker, and linked-files host on first demand
 * (opening an app or forgetting an uninstalled app's picked files). Preloads `ChatAppPanel`'s chunk
 * alongside `webOpener` so opening an app in a 1:1 chat avoids a second network round trip for its
 * header chrome; the chrome's mount effect captures focus once `React.lazy` resolves.
 */
export function createWebAppsRuntime(profileTranslator: () => Translate): { linkedFiles: LinkedFilesHost; open: AppOpener } {
  const database = () => linkedFilesDatabase(profileDatabase(activeProfileId()));
  const linkedFiles = webLinkedFiles({
    text: () => pickSheetText(profileTranslator()),
    store: idbPickStore(database),
    tabs: linkedFilesTabs(database),
  });
  const open = webOpener({
    apps: () => servicesPlatform?.apps,
    nameIn: nameInChat,
    closeLabel: () => profileTranslator()("common.close"),
    appByLabel: (fingerprint) => profileTranslator()("apps.view.appBy", { fingerprint }),
    stoppedLabel: (title, takedown) => takedownText(title, takedown, profileTranslator()),
    openAgainLabel: () => profileTranslator()("apps.view.openAgain"),
    errorText: (error) => appErrorText(error, profileTranslator()),
    linkedFiles,
  });
  return { linkedFiles, open };
}
