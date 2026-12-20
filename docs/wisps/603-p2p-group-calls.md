# WISP 603: Peer-to-Peer Group Calls

| Field | Value |
|---|---|
| Candidate number | 603; editorial family allocation (600-699, Voice and video) |
| Status | Draft |
| Document kind | Profile |
| Editors | Ghostly contributors; maintainer review pending |
| Dependencies | [02](02-peer-keys.md), [600](600-media.md), [601](601-webrtc-media.md), [602](602-group-calls.md), [902](902-group-mesh.md), [903](903-group-community.md) |
| Implementation | The frame, its checks and the board of who is in the call, in core [`groupMeshCalls.ts`](../../packages/core/src/groupMeshCalls.ts). The engine's [`groupMeshCall.ts`](../../packages/browser/src/engine/groupMeshCall.ts) carries it in private groups and in communities that name no call node, and the app's call button and window ([`P2PGroupCallHost`](../../apps/ui/src/components/P2PGroupCallHost.tsx)) since release 1.18. |
| Summary | Up to 8 members of a group call each other without a forwarding node, one WebRTC connection per pair, signalled over the group's own edges. |
| Availability | Available |
| Notes | For private groups, and communities whose metadata names no call node (WISP 602). Media is DTLS-SRTP on each connection, end to end between two members. Joined from the web app, the extension, Android and the desktop app on macOS and Windows; not from the desktop app on Linux or the CLI yet. Off in a private group past 16 members, on hubs. |

> This is a review draft. Candidate numbers and new wire formats are not registered standards. Normative language describes a candidate requirement, not a shipped guarantee. See the [catalogue](README.md), [implementation evidence](IMPLEMENTATION.md), and [interoperability plan](INTEROP.md).

## Purpose

[602](602-group-calls.md) calls a group through a node that forwards its media: it scales, but someone has to run the node. A private group (`group-mesh/1`, [902](902-group-mesh.md)) has no such node, and a community may not name one. A small call does not need one: with 8 members, each sends its media 7 times, which a home connection carries for audio and a few cameras.

Here every member in the call holds one WebRTC connection ([601](601-webrtc-media.md)) to every other member in it. Two things are fixed: how a member says it is in the call, and how two members set up their connection. Both go in one frame, `group-call-p2p`, on the group's edges. 1:1 calls (`calls/1`) and 602 calls do not change.

## The frame

```
{"t":"group-call-p2p","g":"<group>","e":3,"n":"<nonce>","c":"<sealed>"}
```

| Field | Value |
|---|---|
| `t` | `"group-call-p2p"`. Not `group-signal`, not `group-typing`: an app that does not know it drops it. |
| `g` | The group id, base64url, 22 characters. |
| `e` | The epoch whose secret seals `c`, a whole number of 0 or more. |
| `n` | The 24-byte XChaCha20-Poly1305 nonce, base64url. |
| `c` | The sealed message, base64url, at most 24,576 characters. A longer `c` is dropped before it is opened. The bounds below count characters and `c` counts UTF-8 bytes, so a message with non-ASCII text can be in bounds and still too long: a sender does not send it. |

`c` is the JSON of one message (below) sealed under the message key of epoch `e` (`epochKeys(secret, g, e).message`, as group text is), with the additional data

```
JSON.stringify(["ghostly-group call-p2p", g, e, sender])
```

where `sender` is the member key of the member the frame comes from: on a mesh edge, the member the edge is pinned to. A frame one member replays on its own edge as its own does not open. This is the `group-typing` frame's seal ([902 § Typing](902-group-mesh.md)) under its own tag.

The frame is live, not a message: no id, never stored, never in the chain, never handed on in a catch-up.

### In a community

A community ([903](903-group-community.md)) whose metadata names no call node carries the same messages inside its own application frames (903 § Payments: signed by their author, sealed to the epoch like text), which its hubs pass on live like any frame. These frames are fleeting: no member keeps them, none is handed on in a catch-up, none is a message in anyone's history. The application frame is one of

```
{"t":"group-call-p2p","m":{ presence }}
{"t":"group-call-p2p","to":"<member key>","p":{"e":"<ephemeral>","n":"<nonce>","c":"<sealed>"}}
```

A presence goes in `m` as it is. A signal goes in `p`, sealed to `to` alone as a 903 pair payload is (`sealPair`), with the additional data `JSON.stringify(["ghostly-group call-p2p pair", g, sender, to])`: every member and hub carries it, only `to` opens it, so nobody else learns its SDP or the addresses in its candidates. The sender is the application frame's signer. A member drops a `p` addressed to another member unopened, and a frame whose JSON is over 16 KiB (a text's bound) is not sent. Once the admin names a call node, members drop what they knew of the call: calls go through the node.

A member takes a call's application frame only near the time its author signed on the message that carries it (903 `ts`, under the author's signature): at most 90 seconds before its own clock (the 30 seconds after which a member is out of the call, and a minute for two clocks that differ, as a call node allows a member's request, [602](602-group-calls.md)), and at most a minute after it. It drops any other unopened, whoever handed it on. Hearing one saves nothing, so a member whose app restarts would take again every one it heard since it last saved, and a member away when one was said never had it: without this, a member who kept another's frame could hand it to them later and show its author in the call. A frame a hub passes on late is still taken within those 90 seconds, while its call may still be on; past them, the author's next heartbeat (every 10 seconds) says whether it is.

## Messages

### Presence

```
{ "kind": "presence", "action": "join", "sessionId": "<session>", "seq": 1, "mic": true, "camera": false, "screen": false }
```

| Field | Value |
|---|---|
| `action` | `"join"` when the member comes into the call, `"heartbeat"` every 10 seconds while it is in it and whenever what it sends changes, `"leave"` when it goes. |
| `sessionId` | 8 to 64 characters of `A-Z a-z 0-9 _ -`, new each time the member joins. One member has one session in a call at a time: a presence with a new `sessionId` replaces the one before. |
| `seq` | A whole number of 0 or more (below). |
| `mic`, `camera`, `screen` | Whether the member sends its microphone, its camera, its screen. |
| `screenSound` | Optional: whether its screen share carries sound. Read only while `screen` is true. |

A member's presence goes to every member of the group on the edges it has, so members not in the call see that a call is on and who is in it. A member in the call that hears a `join` or a `heartbeat` from a session it does not hold (a newcomer, or a member back after 30 seconds without a word: its device asleep, or its app started again) sends it a `heartbeat` at once, so it learns who is there without waiting 10 seconds. A `leave` gets no answer. Each side answers the other at most once: after the answer, both hold each other's session.

### Signal

```
{ "kind": "signal", "to": "<member key>", "fromSessionId": "<session>", "toSessionId": "<session>", "seq": 2, "signalType": "offer", "sdp": "v=0…" }
```

| Field | Value |
|---|---|
| `to` | The member it is for, a member key in its canonical z-base32 spelling, never the sender's own. |
| `fromSessionId` | The sender's session. |
| `toSessionId` | Optional: the session of `to` it is for, once the sender knows it. A member drops a signal for a session that is not its own. |
| `seq` | As in a presence. |
| `signalType` | `"offer"`, `"answer"`, `"restart"` (an ICE restart offer, or a request for one without `sdp`), `"candidates"` or `"bye"`. |
| `sdp` | For `offer` and `answer`, and for an offerer's `restart`: the session description, 1 to 16,384 characters. Optional on `restart` (left out when the answerer asks the offerer to restart ICE); left out otherwise. |
| `candidates` | For `candidates`: 1 to 32 ICE candidate lines, each at most 512 characters. Left out otherwise. |

A signal goes only on the edge to `to`. A member sends its `join` before any signal of that session.

### Order and replays

`seq` rises with every frame a session sends, presence and signal alike: a receiver keeps the last `seq` of each session of each member (the current one and the last few ended), and drops a frame whose `seq` is not above it. A frame carried twice, or an old `join` sent again after a `leave`, does not bring a session back. Gaps are normal: a member sees only the signals for it.

## Who offers

Of two members in the call, the one whose member key sorts first, compared as strings, sends the offer; the other answers. Both work it out the same way, so two offers never cross. The answerer that sees no offer within its own timeout waits for the next heartbeat; it never offers itself.

## The call

- **Size.** A call holds at most 8 members. An app does not join a call it sees with 8 in it, and says so. A receiver that already has 8, itself counted while it is in the call (7 others), refuses a presence from a ninth member; those already in stay: who came first is in. Two joins that cross on the way (each app saw 7 and joined) are not told apart by who came first, as each member hears them in its own order: of the members whose `join` a receiver heard within the last 30 seconds (itself among them, from its own join) and the ninth, the one whose member key sorts last, compared as strings, gives way. Only the `join` counts: a member a receiver first heard by a heartbeat (the receiver came later, after a restart or a reconnect, or the join was lost or refused) counts there as in from before, however recently the receiver started hearing it, since that moment differs from member to member and the join does not. A receiver holding the one that gives way takes it out of the call and lets the ninth in; an app that works out that it gives way itself is out of the call, says `leave`, and tells its person the call is full. Who came first counts for the receiver's own place too: a ninth it first hears by a heartbeat, or had in the call before it took its own place (by its join, or by a heartbeat after its place lapsed while it was asleep or its engine restarted), came before it. A presence says nothing of who else hears it, though: one a member out of the call says to this receiver alone, of a made-up session, looks the same. So when its own place is less than 30 seconds old and no member has yet sent its session a signal, the receiver refuses every such ninth for now, keeping each one's last presence, and waits 10 seconds (one heartbeat) from when it first heard one; if no member's signal has reached it by its first frame taken after that, it gives way itself, to the one of them it still hears that it heard first, rather than keep refusing them. A member signals only a session it has in the call, and one that has the receiver in connects to it at once: a receiver signalled since it took its place, before the wait ends too, is among the others' 8, refuses the ninth as before, and never lists it, and so does one whose place was 30 seconds old when it first heard the ninth. A ninth's `leave`, or a presence of another of its sessions, drops what the receiver kept of it (another session is weighed again from then), never the wait: a member out of the call that says a made-up session to the receiver alone and then leaves, or says another, can neither end the wait nor start it again, and the real 8th, kept as well, still gets the place. Room in the call (one of the others left or went quiet) ends the wait, as a signal does: the receiver is no longer a ninth, and keeps its place. A refused member's heartbeats are weighed the same way while those 30 seconds last, so every member works out the same 8 once it has heard everyone's presence. A join lost on the way to one receiver, with a heartbeat of the same member reaching it before the crossing join, can still leave that receiver with another 8 for as long as both stay in the call. So can an app that first hears the member it had missed once its own place is 30 seconds old, and two apps that cannot reach each other and join within 30 seconds can both give way when no member's signal reaches either within 10 seconds of hearing the other. Three limits remain. A receiver whose members' signals take longer than 10 seconds to reach it can still be put out by a heartbeat said to it alone. A member out of the call whose key sorts before the receiver's can still put it out, within 30 seconds of the receiver's join, by saying a made-up `join` or heartbeat to it alone: the receiver takes it for a join that crossed its own (a heartbeat, for one whose join was lost on the way) and gives way at once, with no wait, since in an honest crossing a member that heard the receiver's join first can signal it before the crossing join reaches that member, so a signal does not tell the two apart. And a member can say presences to an app that only watches the call, as it can say anything of itself, so that app counts it among the 8 and does not join while they last; a receiver put out by a made-up presence is then such an app, and so is one that really is the ninth and gives way while a member out of the call keeps saying to it a made-up session it heard before the real 8th's: it lists that member in the 8th's place while the lies last.
- **Out.** A member not heard from for 30 seconds is out of the call, and its connection is closed. A `leave` or a `bye` takes it out at once. A member taken out of the group's roster is out of the call at once, and so is everything kept of it.
- **One session.** A member is in the call with one session at a time. An app with several windows on one connection to the group (browser tabs sharing one engine) lets one of them in: while that window's session is heard (a presence in the last 30 seconds), it sends no `join` or `heartbeat` of another session, and its `leave` lets the next one in at once. Two sessions sent in turn would look to every other member like a new session at each heartbeat, and each would connect to it again.
- **Rate.** A receiver takes at most 40 frames in a burst from one member, and 10 more each second after; it drops the rest. A member flooding frames is held, and nobody else.
- **Hubs.** A private group that runs on hubs ([902 § Hubs](902-group-mesh.md): past 16 members, with a hub known) has no call here. Its members keep edges with their hubs alone, and a hub does not pass a `group-call-p2p` frame on (its additional data names the member on the other end of the edge it came on), so two members that are not hubs would never hear each other: each would see a call of its own, and most of the group would not see it at all. While the group runs on hubs, an app does not join the call, a hub's app neither, and says why. An app in the call when the group moves onto hubs leaves it: it says `leave` on the edges it still has, sends no signal after it, and tells its person why. Back on the full mesh (16 members or fewer, or no hub known any more), the call can be joined again. A community's call (§ In a community) is carried by its hubs and is not concerned, nor is a [602](602-group-calls.md) call.
- **Epochs.** A member seals with the newest epoch it holds and opens with the epoch a frame names, as for group text. A member removed from the group gets no later secret, so it can neither read nor send the call's frames once the others have moved.

## Compatibility

An app from before this WISP drops a `group-call-p2p` frame as it drops any frame type it does not know: it neither sees the call nor joins it. An app from before revision 2026-12-19 still joins the call in a private group on hubs (§ The call, Hubs), and hears only the members it has an edge with. Nothing changes in the membership chain, in group text, in 1:1 calls or in [602](602-group-calls.md) calls. A community whose metadata names a call node calls through it, as before.

## Security and privacy

Every member of the group, in the call or not, learns who is in it and what they send, as the presence goes to all; nobody outside the group learns anything from the frames. Each member in the call learns the network addresses of the others from their candidates, as in a 1:1 call ([601](601-webrtc-media.md)); an app that hides its address uses a relay (TURN) candidate only. The media is sealed between each two members (DTLS-SRTP) and goes through no node. A member can lie about what it sends (`mic`, `camera`): the board shows what it says, and what arrives on the connection is what is heard and seen.

## Open decisions

- Moving a call that grows past 8 to a [602](602-group-calls.md) node.
- A call in a private group on hubs: hubs passing a call's frames on (each message signed by its author, a signal sealed to its member alone, as in a community), or members in the call keeping edges with each other for its length.

## Conformance

A receiver opens a frame only under the epoch it names and for the member it came from, drops a `c` over 24,576 characters unopened, drops a message out of shape, drops a frame whose `seq` is not above the last of its session, in a community drops a call's frame signed more than 90 seconds before its clock or more than a minute after it, refuses a ninth member (itself counted while in the call) unless a member whose `join` it heard within the last 30 seconds has a key that sorts after the ninth's (the last of those gives way, itself too; a member first heard by a heartbeat never does), gives its own place to a ninth it first heard by a heartbeat or had in the call before taking that place, while the place was less than 30 seconds old and no member had signalled it, only once 10 seconds pass from the first such ninth with still no member's signal (refusing every such ninth meanwhile, keeping that moment when one says `leave` or another session, ending the wait when the call has room again, and giving the place to the one still heard that it heard first), takes out a member on its `leave` or `bye`, takes out a member unheard for 30 seconds, and holds a member over its rate. An app neither joins nor stays in the call of a private group while it runs on hubs. The offerer of two members is the one whose key sorts first.

## Revision log

One file per change in [changes/603-p2p-group-calls/](changes/603-p2p-group-calls/) ([how](00-process.md#revisions)). The site lists them here, newest first, and derives the Revision and Updated rows from them.
