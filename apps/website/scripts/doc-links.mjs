// A published document's relative links to Markdown files. The reader (lib/references.ts) turns one into a page of
// the site or a file on GitHub, so one that names no file of the repository opens a GitHub page that does not exist.
import { existsSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";

const SITE = "https://ghostly.tools";
const REPO_FILES = "https://github.com/MiguelMedeiros/ghostly/blob/main";

/** Where the site serves each published document: its repository path (`sourcePaths`, and a WISP's old file) to its file. */
export function publishedFiles(sourcePaths, numbering) {
  return new Map([
    ...sourcePaths.map((path) => [path, posix.basename(path)]),
    ...numbering.filter((entry) => entry.oldFile !== entry.file).map((entry) => [`docs/wisps/${entry.oldFile}`, entry.file]),
  ]);
}

/**
 * `body` (the document at `sourcePath`) with its relative links made whole, as its copy served at /reference/<file>
 * and in /llms-full.txt needs them: there a relative link is read from /reference/ or the site's root, not from the
 * document's folder in the repository, so `../../packages/core/src/frames.ts` or `wisps/400-chat.md` opened a 404.
 * A document the site also publishes (`published`, from publishedFiles) becomes its /reference/ copy, the WISP index
 * the site's /wisps, anything else its file on GitHub's `main`, which the site is built from. Code keeps what it
 * shows. The reader (lib/references.ts) turns the site's own links back into its pages.
 */
export function publishedLinks(body, sourcePath, published) {
  return body.replace(/^```[\s\S]*?^```|`[^`\n]*`|\]\(([^)\s]+)/gm, (match, url) => {
    if (url === undefined || /^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(url)) return match;
    const hashAt = url.indexOf("#");
    const target = hashAt < 0 ? url : url.slice(0, hashAt);
    const hash = hashAt < 0 ? "" : url.slice(hashAt);
    const path = posix.normalize(posix.join(posix.dirname(sourcePath), target));
    if (path.startsWith("../")) return match;
    if (path === "docs/wisps/README.md") return `](${SITE}/wisps`;
    const file = published.get(path);
    return `](${file ? `${SITE}/reference/${file}` : `${REPO_FILES}/${path}`}${hash}`;
  });
}

/** The relative .md links of `body`, as written (`../PROTOCOL.md#4-records`). */
export function docLinks(body) {
  // Code is not read as links: a fenced block or a `span` may show how one is written.
  const prose = body.replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");
  return [...prose.matchAll(/\]\(([^)\s]+)/g)]
    .map((m) => m[1])
    .filter((url) => !/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(url) && /\.md$/i.test(url.split("#")[0]));
}

/** The relative .md links of `body` (the document at `sourcePath`, from the repository's `root`) that name no file. */
export function missingDocLinks(body, sourcePath, root) {
  const from = dirname(resolve(root, sourcePath));
  return docLinks(body).filter((url) => !existsSync(resolve(from, url.split("#")[0])));
}

/** Names that take a `#` and a number and are no repository: standards (PKCS#8). */
const NOT_A_REPOSITORY = new Set(["pkcs"]);

/**
 * The references in `body` to an issue of another repository written `<repo>#N` (no owner) or
 * `MiguelMedeiros/<repo>#N`, other than this repository's `ghostly#N`: a reader of the site may not be able to open it.
 * One written `owner/repo#N` (an upstream project's) is left alone, and so is a document's section (`PROTOCOL.md#4-records`).
 * A full link to an issue or pull request of `MiguelMedeiros/<repo>` is found too. Code too: a span or a block is
 * published as well.
 */
export function privateRefs(body) {
  const short = [...body.matchAll(/(?<![\w./-])(?:MiguelMedeiros\/)?([a-z][\w.-]*)#\d+(?![\w-])/gi)]
    .filter((m) => !/\.md$/i.test(m[1]))
    .filter((m) => m[1].toLowerCase() !== "ghostly" && !NOT_A_REPOSITORY.has(m[1].toLowerCase()))
    .map((m) => m[0]);
  const links = [...body.matchAll(/github\.com\/MiguelMedeiros\/(?!ghostly(?=[/?#]|$))[\w.-]+\/(?:issues|pull)\/\d+/gi)].map((m) => m[0]);
  return [...short, ...links];
}
