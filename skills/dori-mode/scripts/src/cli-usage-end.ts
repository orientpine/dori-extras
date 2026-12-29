export const USAGE_END = `                                       --text-file posts the file's text (real line breaks) the same way as --text. A text
                                       with a literal \\n and no real line break outside code is refused before anything is
                                       sent (SEND_LITERAL_NEWLINE, exit 2; also thread reply|wait|done|open --first and ask)
                                       --status (discord) writes it as the progress message, in discord.statusStyle;
                                       Discord posts show typing first (best effort); --no-typing skips it
                                       --ping USER_ID (digits only) mentions and pings only that user on a new Discord post
                                       --reply ID (Discord, digits only) posts it as a reply to that message, no ping
                                       the same new message (place, --reply, --ping, text) within 10 minutes, or the
                                       place's last post at any age, is not sent again: SEND_DUPLICATE <place> <earlier
                                       id>, exit 3, also for two sends at once (thread reply too; wait|done still set
                                       their status, exit 0); --again sends it anyway; a post prints what the service
                                       holds: SENT <id> len=<n> sha=<8 hex> first="<40 chars>"; an option send does not
                                       take is refused (UNKNOWN_OPTION, exit 2)
  type <pane> --text TEXT | --text-file FILE
                                       type text into an agent pane and confirm it was submitted: Enter, an empty input
                                       box (one more Enter if not), a running turn. Prints SUBMITTED, or NOT_SUBMITTED
                                       <reason> (also in the watch log) and exits 1. Use it for every [LEAD] relay
  presence <slack|discord>             keep the account shown as online until stopped
  transcribe <audio-file>              run hooks.transcribe and print the text
  image <out.png> --text PROMPT | --text-file FILE [--size WxH|auto] [--file REF_IMAGE ...] [--model M]
                                       draw a picture with this account's ChatGPT subscription login (Codex image_generation,
                                       the stand-in for omo generate_image until senpi#5674 is fixed): IMAGE_WROTE <out>,
                                       IMAGE_NO_LOGIN (exit 2) with no chatgpt-subscription login, IMAGE_HTTP_<status> or
                                       IMAGE_NONE; no letters in the prompt, Korean words go on afterwards with code
  inbound slack [--loop MIN]           print INBOUND lines: unread thread replies (threads view), replies in threads
                                       the Dori posted in (any helper), DMs and channels with unread mentions
  inbound telegram [--loop MIN]        print INBOUND lines: the owner's Telegram DMs and his messages in the configured
                                       group topic (DORI_TELEGRAM_TOKEN, DORI_TELEGRAM_OWNER_ID, optional
                                       DORI_TELEGRAM_GROUP_ID, DORI_TELEGRAM_TOPIC_ID), owner-gated getUpdates; his
                                       edits as edit:dm / edit:topic, mid=<message_id> on every line, live-location
                                       refreshes dropped, media with file=<kind>:<file_id>
  inbound discord                      long-running gateway listener: the owner's messages get an eyes reaction and an
                                       inbox row, voice is transcribed, question-card answers are recorded; with
                                       DORI_DISCORD_WATCH_CHANNELS + DORI_DISCORD_WATCH_BOTS a monitoring bot's problem
                                       alert there (DORI_DISCORD_WATCH_MATCH) is a scope:"watch" row for the lead
  eyes off <message id | link>         take this Dori's own eyes off one message at once: an owner message it read and
                                       will not answer (another Dori's work in the pair channel). Prints EYES_OFF
                                       <channel> <id>; the channel comes from the link, eyes.json or
                                       DORI_DISCORD_PAIR_CHANNEL. Other reactions stay.
  ask --text Q --option A [--option B ...] [--thread REF | --reply-to MSG | --channel "<reason>"] [--session ID] [--tmux NAME]
                                       post a Discord question card; the first option is the recommended one. It goes in
                                       its work's thread: --thread, else the open lane thread of the asking session
                                       (--tmux, --session or this pane) or the one thread mapped to it (ASK_THREAD_AUTO);
                                       --reply-to answers the owner's own message where he wrote it; --channel "<reason>"
                                       posts in the channel with the reason on the card; none found: ASK_THREAD_REQUIRED
                                       (exit 2), nothing posted. --release-ask --meaning go|later|no (one per option, in
                                       order) marks a release-asking card: "[release-ask]" after its id in the title, the
                                       meanings kept in the question record (not on the card); an owner tap's inbox
                                       row then carries release_ask:true and the tapped option's meaning. With discord.releaseAsk
                                       set, --release-ask and any card that mentions a release are refused and that way
                                       named (RELEASE_ASK_REFUSED, exit 2); --not-release posts a card that only mentions one
  questions [--open]                   list tracked question cards
  reopen <Qn> / resolve <Qn> [--answer TEXT]
                                       put a card's buttons back / forget a settled question; a card still open (the
                                       owner answered in text) folds into its record with TEXT as the answer
  thread open <title> [--from MSG_ID] [--first TEXT] [--session S]
                                       open and map a work thread; standalone threads require --first
  thread map discord:<id> <session|none>
                                       set the mapped session, preserving the title
  thread mark discord:<id> <MARK|none> set or clear a standing prefix (1-4 ASCII letters or digits)
  thread list                          print mapped thread ids, sessions, titles and marks
  thread set discord:<id> working|waiting|done|standing|unstanding [--open-card]
                                       queue its status; done archives it and removes its mapping
  thread <reply|wait|done> discord:<id> <text> | --text-file FILE [--file PATH ...]
                                       post in a work thread and set its status (working, waiting, done); done archives it
                                       (Discord env: DORI_DISCORD_TOKEN, DORI_DISCORD_GUILD, DORI_DISCORD_CHANNEL, DORI_DISCORD_OWNER)`;
