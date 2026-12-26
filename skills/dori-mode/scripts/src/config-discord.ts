import type { RetiredNames } from "./retired-names.ts";

// "words" marks status as [working] / [waiting] / [done] / [standing]; "emoji" uses 🔄 / 🔔 / ✅ / 📌 (and ⏳ / ✅ in progress text).
export type StatusStyle = "words" | "emoji";

// The speech this Dori uses with its owner in his channel and threads, which what it posts for him has to match (the
// lanes write to the lead politely; 2026-10-20 a lane's ~요 summary went out under ZzangDori's name, owner "가끔 이렇게 너
// 말투 달라지는 거니? 왜 달라지는 거야?"). "" follows discord.locale: Korean is casual (반말), any other locale is not checked.
export type OwnerSpeech = "" | "casual" | "polite";
export const OWNER_SPEECHES: readonly OwnerSpeech[] = ["", "casual", "polite"];
export const ownerSpeechOf = (locale: string, speech: OwnerSpeech = ""): OwnerSpeech => speech || (locale.toLowerCase().startsWith("ko") ? "casual" : "");

// Words the Discord helpers write: thread status words, question-card labels, and how answer times are shown.
// autoUnEye: the listener takes its eyes reaction off the owner's earlier messages once its bot writes in that channel.
// freshness posts nothing in the owner's thread on its own; a silent lane is the lead's to retell. A close posts
// nothing there either; it only marks the thread done (owner Q749). laneStartText is the first message
// dori launch posts in a discord:<id> work thread that has none ({title}, {goal}, {brief}, {done}, {key}, {pane}; a line
// whose placeholder is empty is left out).
// leadRunawayText / leadPausedText follow the LEAD_RUNAWAY / LEAD_AUTOTURN_PAUSED head dori watch posts to the pair channel
// and DORI_DISCORD_CHANNEL when the lead itself ran autoturnLongTurns turns on its own or omo paused it ({pane}, {turns},
// {since}, {reason}). leadRepeatText follows "<head> repeat:" when the last alert that asked for a check is under 30 min
// old ({pane}, {turns}, {since}, {reason}, {min} = minutes since that alert, {at} = its time): it asks for nothing.
export type DiscordWords = {
  readonly statusStyle: StatusStyle;
  readonly autoUnEye: boolean;
  readonly laneStartText: string;
  readonly leadRunawayText: string;
  readonly leadPausedText: string;
  readonly leadRepeatText: string;
  // minutes a done (✅) thread in DORI_DISCORD_CHANNEL stays quiet before freshness archives it (0: never; a thread an open
  // lane, an open card or a pending rename holds is left open)
  readonly autoArchiveMin: number;
  readonly working: string;
  readonly waiting: string;
  readonly standing: string;
  readonly done: string;
  readonly other: string;
  readonly pick: string;
  readonly recommended: string;
  readonly answered: string;
  readonly ownerOnly: string;
  // a tap on a card whose post Discord has not answered yet, past the wait a tap can afford
  readonly cardPosting: string;
  readonly byButton: string;
  readonly byText: string;
  // a card folded by dori resolve: the owner answered in a message (--answer), or closed: nobody answered
  readonly byReply: string;
  readonly closed: string;
  readonly locale: string;
  readonly timeZone: string;
  readonly ownerSpeech: OwnerSpeech;
  // names the owner should not read any more, each with what to write instead ({"OldDori": "NewDori"}): a post for him that
  // uses one in its own words is refused (retired-names.ts; empty: no check)
  readonly retiredNames: RetiredNames;
  // the one way a release is asked on this host, when a dori ask card is no release approval there: dori ask then refuses a
  // card that mentions a release, unless it says --not-release, and names this (release-ask.ts; empty: no check)
  readonly releaseAsk: string;
  // the user id of this Dori's own bot; Discord writes refuse a DORI_DISCORD_TOKEN of another bot (empty: no check)
  readonly botId: string;
  // role ids that call this Dori besides the roles its bot member has (read at listener start): an owner message anywhere
  // in the guild that mentions its bot or one of these roles reaches the inbox (scope "mention")
  readonly mentionRoleIds: readonly string[];
  // names the owner calls this Dori by ("짱돌", "짱도리", "ZzangDori"): an owner message in the pair channel that names none
  // of them, mentions neither its bot nor its roles and replies to none of its posts did not call it, so its eyes come off
  // when another Dori answers that message (empty: they stay until this Dori writes there)
  readonly callNames: readonly string[];
};

export const defaultDiscordWords: DiscordWords = {
  statusStyle: "words",
  autoUnEye: true,
  laneStartText: "{title}\nGoal, in your words: {goal}\n{brief}\nDone when: {done}",
  leadRunawayText: "The lead {pane} has started {turns} turns on its own since its last user message ({since}). Other Dori: type one short check message into {pane}; do not stop it.",
  leadPausedText: "omo paused the lead {pane} after {turns} turns on its own ({reason}, since {since}). Other Dori: type one short check message into {pane}; do not stop it.",
  leadRepeatText: "The lead {pane} is still on its own ({turns} turns). A check was already asked for {min} min ago ({at}): send no new message.",
  autoArchiveMin: 30,
  working: "working",
  waiting: "waiting",
  standing: "standing",
  done: "done",
  other: "Write my own",
  pick: "Pick {n}",
  recommended: "recommended",
  answered: "answered",
  ownerOnly: "Only the owner can answer this.",
  cardPosting: "This card is still being posted; tap again.",
  byButton: "button",
  byText: "typed",
  byReply: "reply",
  closed: "closed (no answer)",
  locale: "en-US",
  timeZone: "UTC",
  ownerSpeech: "",
  retiredNames: {},
  releaseAsk: "",
  botId: "",
  mentionRoleIds: [],
  callNames: [],
};
