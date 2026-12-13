# Third-party notices

Ghostly itself is MIT licensed ([LICENSE](LICENSE)). This file names third-party work that Ghostly ships or downloads
and that asks for credit or a pointer to its source. The npm and Cargo dependencies of the apps carry their own
licenses in their packages.

## Translation (Desktop app)

The Desktop app translates on the computer with a translation runtime it downloads with the first language model
(`native/translation`, built by `tools/scripts/prepare-translation-runtime.mjs`; see
[docs/AUTO-TRANSLATE.md](docs/AUTO-TRANSLATE.md)).

- **Translation models.** The models are the ones Mozilla trained for Firefox Translations
  (https://github.com/mozilla/translations), under the Mozilla Public License 2.0. Ghostly does not redistribute them:
  the app downloads each one from Mozilla's own CDN (`firefox-settings-attachments.cdn.mozilla.net`), the files
  Firefox itself reads, and checks each file against a pinned SHA-256.
- **Bergamot.** The runtime's QVAC addon, `@qvac/translation-nmtcpp` (Apache-2.0, Tether), has the
  `bergamot-translator` engine (MPL-2.0, from the Bergamot project and Mozilla) compiled into it. The source of the fork
  the addon builds is at https://github.com/tetherto/qvac-ext-bergamot-translator, and the original at
  https://github.com/browsermt/bergamot-translator.
- **Bare.** The runtime's `bare` binary is Bare (https://github.com/holepunchto/bare, Apache-2.0, Copyright 2022
  Holepunch Inc). Its LICENSE and NOTICE are in the runtime's archive, under `licenses/bare-runtime/`.

## Emoji names (every app)

The emoji's names and keywords in each language but English (`apps/ui/src/lib/emojiNames/<language>.json`, which the
emoji panel loads for the app's language) are taken from the Unicode Common Locale Data Repository (CLDR) 49
annotations (https://cldr.unicode.org, the `cldr-annotations-full` and `cldr-annotations-derived-full` packages, read
by `tools/scripts/emoji-names.mjs`). They are under the Unicode License v3:

```text
Copyright © 2001–2026 Unicode, Inc.

UNICODE LICENSE V3

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.

SPDX-License-Identifier: Unicode-3.0
```
