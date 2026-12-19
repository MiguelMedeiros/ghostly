# Features

What Ghostly does today, in one list. Each part has its own guide: [Chat](CHAT.md), [Wallets](WALLETS.md), [Identities](IDENTITIES.md), [Several devices](DEVICES.md), [Transports](TRANSPORTS.md), [Apps](APPS.md). How it fits together: [Architecture](ARCHITECTURE.md).

## Chat

- One chat type and one invite: a `ghostly1…` code, link or QR code.
- Live peer to peer over WebRTC, Iroh or HyperDHT, with the DHT as the fallback. The chat header's connection icon shows how you are connected, and you can pick a transport or "DHT only" per chat.
- Replies, edits of your own texts, emoji reactions, forwards to up to five chats and groups at once, a typing indicator that also says recording or a bot's status (1:1 and private groups, can be turned off) and WhatsApp-style delivery marks.
- Rich text with lists, quotes, headings and links, @mentions in groups, link previews made by the sender, location cards, and cards for invites, Nostr keys, identities and payment codes.
- Voice messages you can lock, pause, discard and play at 1.5× or 2×, and download as MP3. GIFs, emoji, message details, per-chat mute.
- Folders in the chat list: your own sections of chats and groups, each with its unread added up, that fold to their header.
- Files of any size, resumable and checked by digest, pasted or dropped into the chat. Videos and audio files play inside the chat (on Desktop, from the stored file, whatever the size). Large files ask the receiver first; a stuck one can be sent again. A file sent while your contact is away shows in their chat at once, in its place among your texts, and its bytes follow once you are both live.
- Scrolled up, a new message stays put and a ↓ pill counts it. A long chat opens at once on its last messages.
- Voice and video calls, with screen sharing inside the call (not yet on Linux Desktop, which calls with its own media: WebKitGTK has no WebRTC). Choose the microphone, camera and speaker in Settings → Audio & video, or during a call.
- Your own TURN server (Settings → Network) for networks that let no direct path through, for chats and calls, Linux Desktop calls included. Backups leave its credential out.
- Your own Iroh relays in the same place, used by the web app, the extension and Desktop alike, so a browser and a Desktop on a self-hosted relay find each other.
- Private groups of up to 32 (through hubs past 16) and communities of up to 256, joined by a link.
- Files, pictures, videos and voice messages in groups, up to 100 MiB a file: everyone sees them at once, and each member's app fetches them from a member who has them. Voice messages and files up to 8 MiB download by themselves; larger ones on **Download** (Settings → Data & storage → Download automatically in groups).
- Group calls of up to 8 with everyone's devices linked directly, in a private group (not past 16 members) or a community with no call node; or in a community through the node the admin names, sealed end to end when the group asks. Not from Linux Desktop or the CLI yet.

More: [Chat](CHAT.md).

## Money

- Wallets per network: **Mainnet** (real money) and **Testnet** (test coins) side by side, in tabs.
- Cashu ecash, Lightning, Spark, Ark (Arkade and Bark), Fedimint, on-chain Bitcoin and USDT. Which rail runs on which network: [Rails and networks](WALLETS.md#rails-and-networks).
- Several Lightning cards per network, each backed by a source you choose (a Cashu mint, Fedimint, Breez, NWC, LND, Core Lightning or a WebLN wallet). Pays invoices, Lightning addresses and LNURL.
- Pay or request in a chat from the composer: **+ → Payment**.
- Mainnet spends ask for a clear confirmation. A wallet with money still on its way cannot be removed by accident. Testnet coins come from **Get test coins**, only when you ask.

More: [Wallets and payments](WALLETS.md).

## Identity

- A profile per person, each with its own keys and a `did:dht`. The profile switcher shows **New** when another unlocked profile has a message waiting (Settings → Profile → Check other profiles).
- Prove you also hold another identity: Nostr, Bluesky (AT Protocol), Pubky, a DID, a domain, SSH, OpenPGP or a Bitcoin address.
- Share an identity with one chat at a time. Contacts see it as an ID card with its public profile.

## Your devices and data

- The same profile on several devices (web, desktop and extension, up to 4): one is active at a time, and **Use here** moves everything to the one in your hand. Add a device with a code and your lock password; take over from a lost one, or remove it. Both devices must be online for a move, and Mainnet money keeps a profile where it is for now. More: [Several devices](DEVICES.md).
- Sealed backups to a file or S3, restored as a new profile. A light backup leaves out files over 1 MB.
- Desktop's **Storage used** (Settings → Data & storage) counts the app's databases, the profile's files on disk and copies being saved, with the parts behind its ⓘ.

More: [Identities](IDENTITIES.md).

## Web app

- Installs as an app: offline start, Share to Ghostly, `web+ghostly:` links, shortcuts and an unread badge.
- **Wake me while closed**: a contact's message or call, or a mention in a private group, wakes the closed web app with a push that carries no content, sent by the other person's own app.

More: [On the web](WEB.md#install-it).

## Apps

- Mini-apps and games, installed from the official store, from another store you add by its link, from an app's link or from a contact's card. Chess is the first.
- Each app is checked against its publisher's signature before it installs, and runs in a sandbox apart from your chats, keys and wallets. It reaches the internet only with the permission you grant at install.
- Open an app in a 1:1 chat to play with that contact, live, while you are both online. Each side keeps the game.
- An app from a store updates to the version that store lists; a version its publisher revoked or a store removed is stopped.
- On the web app and on Desktop for macOS and Linux. Not yet on Desktop on Windows or in the extension.

More: [Apps and the official store](APPS.md).

## Shared services

- Share a web app running on your machine (`localhost`) with a contact while you are online, over the chat's live connection. Desktop and the extension can share and open them; the web app cannot. Desktop asks you, in a system dialog, before it reaches a local address.

More: [Calls and shared services](CHAT.md#calls-and-shared-services).

## Bots and scripts

- `ghostly` runs the app's own engine without a screen, for bots: `ghostly1` invites, groups, files, wallets, typing, replies, edits, reactions, voice calls with the audio on a socket, and a JSON event stream ([packages/cli](../packages/cli/README.md)).
- The older Rust `ghostly-cli` was removed after 1.0: bots use `ghostly`.

More: [CLI](CLI.md), [AI agents and bots](AI-AGENTS.md), [SDK](SDK.md).
