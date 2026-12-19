# WISP 10xx: My Ghostly OS Storage

| Field | Value |
|---|---|
| Candidate number | 10xx; number to be defined |
| Status | Draft |
| Editors | Ghostly contributors; maintainer review pending |
| Dependencies | [1000](1000-storage.md), [05](05-backups.md), [401](401-paired-chat.md), [405](405-status-cards.md), [406](406-message-buttons.md), [501](501-paired-files.md) |
| Implementation | Not built in Ghostly's clients. The node side (keep, list, send back, delete) runs in Ghostly OS, with the list as text and buttons only; the `objects` field and the answer to a kept bundle as a card are not sent yet |
| Summary | Your own Ghostly OS node keeps your encrypted backups, reached through your chat with it. |
| Availability | Planned |
| Notes | Backups only: the node cannot hold items for an away contact. Planned in the web app, the extension and Desktop first. |

> This is a review draft. Candidate numbers and new wire formats are not registered standards. See the [catalogue](README.md) and the [storage contract](1000-storage.md).

## Profile

A person who runs a Ghostly OS node at home is paired with it in a 1:1 chat ([401](401-paired-chat.md)): the node is a headless profile ([1100](1100-headless.md)) that knows which chat is its owner's. This adapter uses that chat as a place of [1000](1000-storage.md): bundles go to the node as files, and the node lists, sends back and deletes them on request. There is no new transport, endpoint or credential. The chat's keys already say who is talking, on both sides.

**Configuration** (kept in the profile's local settings, never in a bundle): the chat with the node. The person picks it: the app offers the chats whose contact has sent a Ghostly OS status card. A node that announces itself is an open decision.

**Description**: "My Ghostly OS · <the chat's name>".

## Operations

| Contract | In the node's chat |
|---|---|
| `put(name, bytes)` | Send the envelope as a file ([501](501-paired-files.md), `files/3` or later). The adapter's name is not sent; the node names the object itself (below). The put is done when the node answers the file's message with a list card that holds an object of that size and digest, not when the transfer ends. |
| `list()` | Send the text `backups`. The node answers with a list card (below). |
| `get(name)` | Press the list card's button `send.<stem>`. The node sends the object back as a file, replying to the press. |
| `remove(name)` | Press the list card's button `backups.delete`. The node posts a delete card; press its button `del.<stem>`. The node edits that card with `chosen` set to that button and `closed`. |
| `presign` | None. This place cannot hold items for an away contact ([404](404-store-and-forward.md)). |

`<stem>` is the object's name without `.ghostly-backup`.

**Test**: send `backups` and get a list card back within 30 seconds. Nothing is written: the node keeps only bundles, so a probe object would be refused.

### Object names

The node names an object when it keeps it: `<created>-<random>.ghostly-backup`, where `<created>` is the UTC time it arrived (`YYYYMMDDTHHMMSSZ`) and `<random>` is eight characters of `a-z 2-7`. This is the name of [1000](1000-storage.md#storage-format) without `<space>/backups/`: the chat is the space. The node never keeps the sender's file name. A name that does not match exactly is no object, and the adapter MUST NOT act on it.

### The list card

The node's answer to `backups` is a message with a `buttons` card ([406](406-message-buttons.md)) of id **`backups`**. Its buttons are `send.<stem>` for each object it lists, then `backups.delete`. With no object kept, it has only `backups` (Refresh). Besides the buttons, the card has a field of its own, **`objects`**:

```json
{"kind":"buttons","id":"backups","buttons":[{"id":"send.20261219T210500Z-k3m7qa2z","label":"Send #1"},{"id":"backups.delete","label":"Delete…"}],
 "objects":[{"n":"20261219T210500Z-k3m7qa2z.ghostly-backup","t":1797714300000,"s":48213504,"h":"9f2c1ab04e77d3c1"}]}
```

| Field | Meaning |
|---|---|
| `objects` | The objects of the asking device, newest first: at most **5**, the ones that have a Send button. |
| `objects[].n` | The object's name, as above. |
| `objects[].t` | When it was kept, in milliseconds. It is the time in the name. |
| `objects[].s` | Its size in bytes. |
| `objects[].h` | The first 16 hex characters of its SHA-256, as the node noted it when it was kept. |

`objects` is read only on a card of id `backups` from the node's chat. A reader that does not know this field leaves it out, as any field it does not know ([405](405-status-cards.md#the-readers-rule)): an app without this adapter shows the text and the buttons. The adapter drops an entry that does not hold, and an entry with no `send.<stem>` button that matches it. The message's text says the same in words, a line per object ("1. 2026-12-19 21:05 UTC · 48 MB"), as every reader shows it.

The node keeps the last 5 bundles of a device by default, so the card lists them all. A node that keeps more lists the newest 5 and says how many more it holds in the text. Fetching an older one is an open decision.

### The answer to a bundle

When a file it takes as a bundle arrives, the node answers the file's message (a reply, [400](400-chat.md#replies)):
- **Kept**: a list card, as above, that holds the new object. The adapter takes the put as done when that card holds an object of the size it sent and whose `h` starts the SHA-256 of what it sent ([501](501-paired-files.md) checks the same digest in transit). It then keeps that name, size and digest as the last kept bundle.
- **Not kept**: a text reply that says why: not a passphrase bundle, damaged, too big for the room left, or the node is full. The put fails with that text.

A put the node does not answer within 10 minutes after the transfer ended has failed. The app keeps the staged bundle until a put is done, and tries again on the next open.

## What the node does

- It keeps bundles only from its owner's chat. Another chat's file is declined (above 25 MiB, when it is offered) or deleted once it came. Nothing is said to that chat. It answers `backups` and the buttons only in its owner's chat.
- It checks a bundle without opening it: the clear header of [05](05-backups.md) (version 2, `protection: "passphrase"`), each frame's kind and length, and that the file ends just after the final frame. It refuses a bundle without a passphrase and deletes its copy at once.
- It keeps one copy: once a bundle is saved under its own name, it deletes the copy its own profile received.
- It keeps the last 5 bundles of each device (and up to 8 GiB for one bundle, by default), and leaves room on its disk for its own profile.
- It never logs or shows an object's content, the sender's file name or the profile's name. Its log says sizes and counts.

## Security notes

- **Encrypt before storing.** Only a passphrase bundle goes to the node. The node has no passphrase and opens nothing. An app MUST NOT send a bundle without one to it, as for any remote place ([05](05-backups.md)).
- **Who may ask.** The node lists, sends back and deletes only in its owner's chat. Its owner is that chat's keys ([401](401-paired-chat.md)): someone who cannot sign as the owner cannot ask.
- **A node that lies.** A compromised node can drop a bundle, refuse to send one back, or send an older one. It cannot make one: a bundle opens only with the passphrase. The app shows the time inside a bundle (`createdAt`) at restore, so an older one shows as older, and keeps the digest of its last kept bundle. A copy on the node SHOULD NOT be the only one.
- **What the node learns.** The size of each bundle, when it came, and the frame lengths of [05](05-backups.md). Not the profile's name, chats, keys, wallets or file names.
- **The chat shows the requests.** `backups`, the presses and the node's answers are messages in the chat, so the person sees every backup, fetch and delete there.

## Open decisions

- A node that says what it is (a capability, [03](03-capabilities.md), or a card kind), so the app finds it without the person picking a chat.
- Fetching an object older than the newest 5.
- Restore on a new phone: the owner proves who they are at the node (the person's access to it) and gets a chat that may only list and fetch. This chat's rules are not defined yet.
- A device label in `objects` for a chat that lists several devices' bundles ([06](06-devices.md)).
- Automatic backups: when they run, on which networks, and where the passphrase is kept on the device ([05](05-backups.md#open-decisions)).

## Revision log

One file per change in [changes/10xx-node-storage/](changes/10xx-node-storage/) ([how](00-process.md#revisions)). The site lists them here, newest first, and derives the Revision and Updated rows from them.
