/**
 * Every setting, declared once.
 *
 * The Preferences window renders straight from this list: `group` is its
 * section heading and the order here is the order on screen. Keys are written
 * without the `agentWrangler.` prefix, the way `HostSettings` takes them.
 *
 * This used to be the single source for two front ends — the app's Preferences
 * window and VSCode's settings UI, which read a hand-mirrored copy in
 * `package.json` that a test checked for drift. The extension is gone, so the
 * mirror, the `hosts` filter and that test went with it.
 */

export type SettingType = 'string' | 'boolean' | 'number';

export interface SettingSpec {
  /** Dotted, without the `agentWrangler.` prefix — e.g. `autoPause.percent`. */
  key: string;
  /**
   * What the Preferences window calls it. The key is still shown underneath,
   * because that is its name in `settings.json` and in the documentation — the
   * label is there to be scanned, not to replace it.
   */
  label: string;
  /** The Preferences window's section heading. */
  group: string;
  type: SettingType;
  default: string | boolean | number;
  /** The sentence under the control in Preferences. */
  description: string;
  enum?: string[];
  enumDescriptions?: string[];
  minimum?: number;
  maximum?: number;
  /**
   * The key of a boolean this setting only matters under. Preferences nests it
   * beneath that one and reveals it when it is on — so a feature's own settings
   * are not four unexplained fields sitting next to the switch that governs
   * them. Purely presentational: the value is still read whatever is showing.
   */
  dependsOn?: string;
}

export const SETTINGS: SettingSpec[] = [

  // ---- Conversations ----
  {
    key: 'runner.defaultPermissionMode',
    label: 'Permission mode for new conversations',
    group: 'Conversations',
    type: 'string',
    default: "auto",
    enum: ["default", "acceptEdits", "auto", "plan"],
    enumDescriptions: [
      'Ask before every tool that needs permission.',
      'Accept file edits without asking; still ask for everything else.',
      'A classifier model reviews each action and only asks when it blocks something risky.',
      'Plan first: no tools run until you approve a plan.',
    ],
    description:
      'Permission mode for conversations started from Agent Wrangler. Changeable per session from the pane.',
  },
  {
    key: 'runner.provider',
    label: 'Provider for the next conversation',
    group: 'Conversations',
    type: 'string',
    enum: ['anthropic', 'openai'],
    enumDescriptions: ['Start the next conversation with Claude Code.', 'Start the next conversation with Codex.'],
    default: 'anthropic',
    description: 'Provider selected for the next conversation started from Agent Wrangler.',
  },
  {
    key: 'runner.model',
    label: 'Model for new Claude conversations',
    group: 'Conversations',
    type: 'string',
    default: "",
    description:
      'Model for conversations started from Agent Wrangler (e.g. claude-opus-5). Empty means Claude Code\'s own default.',
  },
  {
    key: 'runner.effort',
    label: 'Reasoning effort',
    group: 'Conversations',
    type: 'string',
    enum: ["", "low", "medium", "high", "xhigh", "max"],
    enumDescriptions: [
      'Claude Code\u2019s own default.',
      'Minimal thinking, fastest answers.',
      'Moderate thinking.',
      'Deep reasoning.',
      'Deeper than high, where the model offers it.',
      'As hard as the model can think. Select models only.',
    ],
    default: "",
    description:
      'How hard Claude thinks before answering, for conversations started from Agent Wrangler. Empty means Claude Code\u2019s own default. A model with no effort levels ignores it, and the conversation pane only offers the levels its own model advertises.',
  },
  {
    key: 'codexRunner.model',
    label: 'Model for new Codex conversations',
    group: 'Conversations',
    type: 'string',
    default: "",
    description:
      'Model for Codex conversations started from Agent Wrangler. Empty uses the Codex default.',
  },
  {
    key: 'codexRunner.effort',
    label: 'Codex reasoning effort',
    group: 'Conversations',
    type: 'string',
    enum: ['', 'low', 'medium', 'high', 'xhigh'],
    enumDescriptions: [
      'Use the selected Codex model\'s default.',
      'Minimal reasoning, fastest answers.',
      'Moderate reasoning.',
      'Deep reasoning.',
      'The deepest reasoning available.',
    ],
    default: '',
    description: 'Reasoning effort for Codex conversations started from Agent Wrangler. Empty uses the model default.',
  },
  {
    key: 'codexRunner.keepAcrossRestarts',
    label: 'Keep Codex conversations running across restarts',
    group: 'Conversations',
    type: 'boolean',
    default: true,
    description:
      'Run Codex conversations in a background Codex server that keeps going when Agent Wrangler’s background service stops or is reinstalled, so a running turn finishes and an approval or question is still waiting when it comes back. Updating Codex restarts that server, which ends a running turn; Agent Wrangler only does that when the service starts and nothing is running. Off runs Codex as a child of the service, which ends with it. Takes effect after a restart.',
  },
  {
    key: 'runner.confirmTakeoverOnSend',
    label: 'Confirm before taking a session over',
    group: 'Conversations',
    type: 'boolean',
    default: false,
    description:
      'Confirm before taking over an idle external session when sending. Estimated status always requires confirmation.',
  },
  {
    key: 'runner.autoResumeLastOnStartup',
    label: 'Resume the last conversation on startup',
    group: 'Conversations',
    type: 'boolean',
    default: true,
    description:
      'After a window reload, resume the conversation this window was running. Only the most recent one, only if it was running in the last few hours, and never one something else has picked up in the meantime.',
  },
  {
    // Every Claude conversation runs in a session host that outlives the app
    // (#122), so this applies to all of them: it no longer hangs off a switch.
    key: 'lifecycle.orphanIdleHours',
    label: 'End conversations left idle for (hours)',
    group: 'Conversations',
    type: 'number',
    default: 24,
    minimum: 0,
    description:
      'Every Claude conversation keeps its claude process and MCP servers running in the background, several hundred MB each. One nobody has sent a message to or answered for this many hours is ended to free that memory, but only if it is idle: never one that is working, waiting on a question or permission, or running background tasks. Having it open in a tab does not count as use. Sending it a message resumes it with nothing lost. Time the machine spends asleep does not count. 0 = never (conversations then pile up until they are closed).',
  },
  {
    key: 'orchestration.enabled',
    label: 'Run tasks in worktrees of their own (experimental)',
    group: 'Conversations',
    type: 'boolean',
    default: false,
    description:
      'Adds a Tasks button beside + New. A task is an objective and its acceptance criteria, run by one agent on the launcher’s model and effort in a new git worktree and branch beside the repository, never in the checkout you work in. It survives quitting and reinstalling Agent Wrangler, and ends with a branch and a diff for you to review. Takes effect after a restart.',
  },
  {
    key: 'orchestration.parallelTasks',
    dependsOn: 'orchestration.enabled',
    label: 'Run a mission’s independent tasks at the same time (experimental)',
    group: 'Conversations',
    type: 'boolean',
    default: false,
    description:
      'A plan approved while this is on runs the tasks that do not depend on each other at once, two per repository by default, each in a worktree of its own. Each task’s branch is merged into the mission branch when its checks pass, one at a time, and the mission check runs after every merge. Off runs every task in turn in one worktree. A mission keeps the mode it was approved with, replans included.',
  },

  // ---- Agents and status ----
  {
    key: 'stuckThresholdSeconds',
    label: 'Call a silent agent stuck after',
    group: 'Agents and status',
    type: 'number',
    default: 600,
    minimum: 10,
    description:
      'A busy session with no transcript writes or hook events for this long is shown as POSSIBLY STUCK. Keep it generous: the model is silent while thinking or writing a large file, routinely for 2–6 minutes.',
  },
  {
    key: 'pollIntervalSeconds',
    label: 'Reconciliation poll interval',
    group: 'Agents and status',
    type: 'number',
    default: 5,
    minimum: 2,
    description:
      'Reconciliation poll interval (pid liveness, staleness, missed file events).',
  },
  {
    key: 'endedWindowHours',
    label: 'Keep ended sessions visible for',
    group: 'Agents and status',
    type: 'number',
    default: 48,
    minimum: 1,
    description:
      'Show ended sessions whose last activity is within this window.',
  },
  {
    key: 'maxEndedSessions',
    label: 'Most ended sessions to show',
    group: 'Agents and status',
    type: 'number',
    default: 50,
    minimum: 0,
    description:
      'Maximum number of ended sessions to show.',
  },
  {
    key: 'notifyOnWaiting',
    label: 'Notify when an agent needs you',
    group: 'Agents and status',
    type: 'boolean',
    default: true,
    description:
      'Show a notification when a session needs permission, is waiting on you, or is done, while Agent Wrangler is open in a browser tab. On by default, so allowing notifications in a tab is all it takes.',
  },
  {
    key: 'notifyWhenWindowClosed',
    label: 'Notify while no tab is open',
    group: 'Agents and status',
    type: 'boolean',
    default: true,
    description:
      'With no Agent Wrangler tab open, it keeps running in the background. Show a macOS notification on this Mac when a session needs permission, is waiting on you, or is done. Discord integration, when it is on, posts to Discord as well.',
  },
  {
    // #68: the lease hook is installed with the status hooks either way; off,
    // it is told about no resource and every tool call goes straight through.
    key: 'leases.enabled',
    label: 'One agent at a time for exclusive resources (experimental)',
    group: 'Agents and status',
    type: 'boolean',
    default: false,
    description:
      'Make agent sessions take turns with things only one of them may use at a time, such as installing Agent Wrangler itself (npm run app:install). A session whose command needs a resource another session holds waits for it (10 minutes for the installed app, 15 unless a resource says otherwise), then is told it is in use and why. Resources are listed under "leases.resources" in settings.json; the default list has only the installed app. Needs the status hooks installed, and applies to sessions started after they are.',
  },
  {
    key: 'openAtLogin',
    label: 'Open at login',
    group: 'Agents and status',
    type: 'boolean',
    default: false,
    description:
      'Start Agent Wrangler’s background service when you log in, without opening a browser. Either way it is restarted after a crash, never after a stop.',
  },

  // ---- Inbox (docs/plans/triage-inbox.md §7; #205, #210) ----
  {
    key: 'inbox.enabled',
    label: 'Open the Inbox first',
    group: 'Inbox',
    type: 'boolean',
    default: true,
    description:
      'The workbench opens on the Inbox: sessions grouped by what you have to do (Needs a decision, Your turn, Running). Off, it opens on All sessions, the table, as before. The Inbox stays one click away either way.',
  },
  {
    key: 'inbox.parkAfterMinutes',
    label: 'Park reviewed sessions after (minutes)',
    group: 'Inbox',
    type: 'number',
    default: 120,
    minimum: 0,
    description:
      'A session you have reviewed that sits idle this long moves to Parked, at the foot of the Inbox, so the list shows what still needs you. Parking stops nothing: the session stays live, and it comes back by itself when it starts working, asks something or finishes a new turn. 0 = never park on time alone (Park in a row menu and Park everything reviewed still work).',
  },

  // ---- Notifications (#211): one policy for every channel ----
  {
    key: 'notify.channels',
    label: 'Where notifications go',
    group: 'Notifications',
    type: 'string',
    default: 'tab,push,discord,mac',
    description:
      'Comma-separated, in order of preference: tab (an open Agent Wrangler tab), push (a paired phone, by Web Push), discord, mac. Each notification goes to the first one that can take it right now, never to all of them. A tab counts only while you are around; a channel left out is never used. Each channel’s own switch still turns it off: the two notify switches under Agents and status, Post to Discord under Experimental.',
  },
  {
    key: 'notify.staleAfterMinutes',
    label: 'Tell me about finished work after',
    group: 'Notifications',
    type: 'number',
    default: 30,
    minimum: 1,
    description:
      'Minutes. A session that finishes is not announced; finished work you have not reviewed for this long is, in one notice for all of it ("3 finished, unread for 30+ min"). Permission prompts, questions and plans are always announced right away.',
  },
  {
    key: 'notify.digestIntervalMinutes',
    label: 'At most one finished-work notice every',
    group: 'Notifications',
    type: 'number',
    default: 30,
    minimum: 1,
    description: 'Minutes. However much more finishes in between, the next notice about finished work waits this long.',
  },
  {
    key: 'notify.finishedImmediately',
    label: 'Announce every finish right away',
    group: 'Notifications',
    type: 'boolean',
    default: false,
    description:
      'The old behaviour: a notification each time a session finishes, instead of the batched one for work left unread. Still one channel per notification.',
  },

  // ---- Telemetry ----
  {
    key: 'telemetry.enabled',
    label: 'Record per-turn usage',
    group: 'Telemetry',
    type: 'boolean',
    default: true,
    description:
      'Keep a local record of each turn in the conversations Agent Wrangler runs: models used, tokens, estimated cost, effort, durations, tool counts and time spent waiting on you. Metadata only, never what was said. It stays on this machine, in the app\'s data folder under orchestration/telemetry, and nothing is sent anywhere. Delete the folder to remove it. Off records nothing.',
  },
  {
    key: 'telemetry.attention',
    label: 'Record how sessions get noticed',
    group: 'Telemetry',
    type: 'boolean',
    default: true,
    description:
      'Keep a local record of how sessions that need you get noticed and handled: status changes, how long asks wait and which client answers, notices sent, which conversation you open and for how long, how many agents are busy or waiting, and which workbench pages and aw commands you use. Ids, names, times and counts only, never what was said, titles or paths. It stays on this machine, in the app\'s data folder under attention, is kept for 90 days, and nothing is sent anywhere. aw metrics attention summarises it. Off records nothing.',
  },

  // ---- Plan usage ----
  {
    key: 'showUsage',
    label: 'Show plan usage cards',
    group: 'Plan usage',
    type: 'boolean',
    default: true,
    description:
      'Show provider-specific plan-usage cards above the agent table for Claude Code and Codex. Each provider is read through its own local authenticated client.',
  },
  {
    key: 'usagePollIntervalSeconds',
    label: 'How often to re-read plan usage',
    group: 'Plan usage',
    type: 'number',
    default: 60,
    minimum: 15,
    description:
      'How often to re-read plan usage, in seconds. Reads cost no tokens and every window shares one read per interval, so the only limit is the endpoint\'s own. Near a limit (90%, or 10 points below the auto-pause threshold) Agent Wrangler polls every 20s regardless, since that is when the numbers start mattering by the minute. The reset countdown ticks locally between reads, and a failed read leaves the last numbers up until the next one.',
  },
  {
    key: 'autoPause.enabled',
    label: 'Pause every agent near the plan limit',
    group: 'Plan usage',
    type: 'boolean',
    default: false,
    description:
      'Pause every running agent automatically once a plan limit reaches the percentage below, so a burst of agents cannot spend the rest of the window while you are not looking. Paused agents are stopped, not ended: resume them from the dashboard\'s pause button and they carry on from where they were. A turn in flight when the pause lands may have to be retried.',
  },
  {
    key: 'autoPause.percent',
    dependsOn: 'autoPause.enabled',
    label: 'Pause at this percentage',
    group: 'Plan usage',
    type: 'number',
    default: 98,
    minimum: 50,
    maximum: 100,
    description:
      'The usage percentage that triggers the automatic pause, across any limit window (5-hour, weekly, or model-scoped). It fires once per approach: after firing it re-arms only when usage falls back below this, so resuming an agent on purpose is not undone at the next poll.',
  },

  // ---- Dictation ----
  {
    key: 'dictation.modelPath',
    label: 'Whisper model',
    group: 'Dictation',
    type: 'string',
    default: "",
    description:
      'Whisper model (.bin) for dictation. Empty uses ~/.cache/agent-wrangler/whisper/ggml-base.en.bin, which Agent Wrangler offers to download.',
  },
  {
    key: 'dictation.whisperPath',
    label: 'Path to whisper-cli',
    group: 'Dictation',
    type: 'string',
    default: "",
    description:
      'Path to whisper-cli. Empty searches PATH and the Homebrew prefixes.',
  },
  {
    key: 'dictation.ffmpegPath',
    label: 'Path to ffmpeg',
    group: 'Dictation',
    type: 'string',
    default: "",
    description:
      'Path to ffmpeg, used to record the microphone. Empty searches PATH and the Homebrew prefixes.',
  },

  // ---- Binaries ----
  {
    key: 'claudeBinaryPath',
    label: 'Claude Code binary',
    group: 'Binaries',
    type: 'string',
    default: "claude",
    description:
      'Binary used when resuming a session in a terminal (claude --resume <id>).',
  },
  {
    key: 'codexBinaryPath',
    label: 'Codex binary',
    group: 'Binaries',
    type: 'string',
    default: "codex",
    description:
      'Codex CLI binary used for plan usage and conversations. The default discovers the newest compatible executable bundled with the OpenAI Codex extension, then falls back to PATH. Set an explicit path to override discovery.',
  },

  // ---- Browser ----
  // On by default (plan §8): it listens on this Mac only, and nothing behind
  // it opens without a sign-in link from `aw web open`.
  {
    key: 'web.enabled',
    label: 'Open in a browser',
    group: 'Browser',
    type: 'boolean',
    default: true,
    description:
      'Serve the workbench to browsers on this Mac, at http://127.0.0.1 on the port below. Only this Mac can reach it, and a browser needs a single-use sign-in link to get in: run "aw web open" in a terminal. Off closes the listener and every open browser tab.',
  },
  {
    key: 'web.port',
    dependsOn: 'web.enabled',
    label: 'Port',
    group: 'Browser',
    type: 'number',
    default: 7391,
    minimum: 1024,
    maximum: 65535,
    description:
      'The port the browser workbench listens on, on 127.0.0.1. Takes effect at once; open tabs reconnect to the new port only after you open the new address.',
  },
  // Off by default (plan §8, #136): the only setting that makes Agent
  // Wrangler listen beyond this Mac. Not nested under web.enabled because
  // Preferences nests one level only; it does nothing while that is off.
  {
    key: 'web.lan.enabled',
    label: 'Allow devices on my home network',
    group: 'Browser',
    type: 'boolean',
    default: false,
    description:
      'Also serve the workbench over HTTPS on this Mac’s home-network addresses, so a phone or another computer on the same network can open it. Needs "Open in a browser" on. Each device must trust Agent Wrangler’s local certificate authority once (download it from a signed-in browser on this Mac at /ca.mobileconfig) and be paired before it can sign in. Only for a network you trust; never forward this port from your router. Off, nothing listens beyond this Mac.',
  },
  {
    key: 'web.lan.port',
    dependsOn: 'web.lan.enabled',
    label: 'HTTPS port',
    group: 'Browser',
    type: 'number',
    default: 7392,
    minimum: 1024,
    maximum: 65535,
    description: 'The port for home-network access. The macOS firewall, if on, must allow Agent Wrangler to accept incoming connections.',
  },
  {
    key: 'web.lan.certFile',
    dependsOn: 'web.lan.enabled',
    label: 'Your own certificate (optional)',
    group: 'Browser',
    type: 'string',
    default: '',
    description:
      'Path to a PEM certificate (with its chain) to use instead of the one Agent Wrangler’s local CA issues. Used only when the key below is set too.',
  },
  {
    key: 'web.lan.keyFile',
    dependsOn: 'web.lan.enabled',
    label: 'Your own private key (optional)',
    group: 'Browser',
    type: 'string',
    default: '',
    description: 'Path to the unencrypted PEM private key for the certificate above.',
  },

  // ---- Experimental ----
  // Off by default and grouped apart on purpose: everything here can reach
  // outside the machine, and none of it has been lived with long enough to be
  // switched on for someone who did not go looking for it.
  {
    key: 'remote.enabled',
    label: 'Discord integration',
    group: 'Experimental',
    type: 'boolean',
    default: false,
    description:
      'Mirror permission prompts to a Discord channel, so you can answer them while away from the machine. Agent Wrangler stays in charge: Discord shows the same choices the dashboard does, and pressing one runs the same action. Connect a bot from the Agent Wrangler menu — the token is kept in the keychain, not here. Nothing is published until that is done and at least one user below is authorised.',
  },
  {
    key: 'remote.discord.guildId',
    dependsOn: 'remote.enabled',
    label: 'Discord server ID',
    group: 'Experimental',
    type: 'string',
    default: '',
    description:
      'The server the channel belongs to. A press from anywhere else is ignored. Turn on Developer Mode in Discord, then right-click the server and Copy Server ID.',
  },
  {
    key: 'remote.discord.channelId',
    dependsOn: 'remote.enabled',
    label: 'Discord channel ID',
    group: 'Experimental',
    type: 'string',
    default: '',
    description:
      'The channel prompts are posted to. A private channel is the sensible choice, in which case the bot must be given access to it explicitly — being in the server is not enough.',
  },
  {
    key: 'remote.discord.authorizedUserIds',
    dependsOn: 'remote.enabled',
    label: 'Authorised Discord users',
    group: 'Experimental',
    type: 'string',
    default: '',
    description:
      'Comma-separated Discord user IDs allowed to answer prompts. IDs rather than usernames: a username can be changed and reused, and this is the only thing between someone in the channel and a permission decision. Empty means nobody, and nothing is published at all.',
  },
  {
    key: 'remote.notificationsEnabled',
    dependsOn: 'remote.enabled',
    label: 'Post to Discord',
    group: 'Experimental',
    type: 'boolean',
    default: true,
    description:
      'The master switch behind the toolbar’s Discord button, which is the same setting and is the quick way to flip it. Off posts nothing at all — no permission prompts, no finished-agent messages, no auto-pause announcements — and closes any card still open in the channel. The prompts themselves are untouched: they wait in Agent Wrangler, and switching this back on republishes the ones still being asked.',
  },
  {
    key: 'remote.notifyOnDone',
    dependsOn: 'remote.enabled',
    label: 'Say when an agent finishes',
    group: 'Experimental',
    type: 'boolean',
    default: true,
    description:
      'Post a message when an agent finishes its task, alongside the permission prompts. It has no buttons — nothing is waiting on you — and names the agent, repository and branch, never anything it said. Auto-pause is announced the same way and is not covered by this switch: everything stopping is not optional news.',
  },
  {
    key: 'remote.relay.enabled',
    label: 'Remote control over the internet',
    group: 'Experimental',
    type: 'boolean',
    default: false,
    description:
      'Use the workbench from a phone or another computer anywhere, through your own Supabase project, without opening anything on this Mac: it only connects out. Everything sent is encrypted to a device you paired here, so Supabase relays only ciphertext. Set up the project first (docs/remote-control-setup.md), then sign in and pair a device below.',
  },
  {
    key: 'remote.relay.url',
    dependsOn: 'remote.relay.enabled',
    label: 'Supabase project URL',
    group: 'Experimental',
    type: 'string',
    default: '',
    description: 'From your Supabase project’s Settings › API, e.g. https://abcd1234.supabase.co.',
  },
  {
    key: 'remote.relay.anonKey',
    dependsOn: 'remote.relay.enabled',
    label: 'Supabase anon (publishable) key',
    group: 'Experimental',
    type: 'string',
    default: '',
    description:
      'From the same page. It is a public value: it only names the project, and every table and channel needs your own sign-in. Never paste the service-role or secret key here.',
  },
  {
    key: 'remote.relay.siteUrl',
    dependsOn: 'remote.relay.enabled',
    label: 'Remote control site',
    group: 'Experimental',
    type: 'string',
    default: 'https://agentwrangler.netlify.app',
    description: 'Where the remote control page is served. The pairing QR code opens it.',
  },
];

/**
 * Keys a setting once had and no longer does. Startup removes them from
 * `settings.json`, so a stale value does not read as though it still applied.
 * - `experimental.sessionHosts` (#122): every Claude conversation runs in a
 *   session host; there is nothing left to switch.
 * - `experimental.coreDaemon` (#142): the core always runs in the background
 *   service; the Electron window it switched away from is gone.
 * - `dictation.livePreview`, `dictation.inputDevice` (#147): they configured the
 *   Mac-microphone recorder; dictation records in the browser now.
 */
export const RETIRED_SETTING_KEYS: readonly string[] = [
  'experimental.sessionHosts',
  'experimental.coreDaemon',
  'dictation.livePreview',
  'dictation.inputDevice',
];

/** Group headings in declaration order, with no duplicates. */
export function settingGroups(): { group: string; settings: SettingSpec[] }[] {
  const out: { group: string; settings: SettingSpec[] }[] = [];
  for (const s of SETTINGS) {
    const last = out[out.length - 1];
    if (last && last.group === s.group) last.settings.push(s);
    else out.push({ group: s.group, settings: [s] });
  }
  return out;
}

/**
 * The distinct `dependsOn` keys, in the order Preferences first meets them —
 * one per collapsible card it needs to build. Pure so it can be tested without
 * the DOM: this is the list the window's disclosure cards are keyed by.
 */
export function dependentParentKeys(settings: SettingSpec[] = SETTINGS): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of settings) {
    if (s.dependsOn && !seen.has(s.dependsOn)) {
      seen.add(s.dependsOn);
      out.push(s.dependsOn);
    }
  }
  return out;
}

/**
 * Checks the assumption Preferences relies on to nest a `dependsOn` field
 * under its switch: the switch is a declared boolean, and it is declared
 * *before* anything that depends on it. Both matter for the same reason — the
 * window builds the switch's row first and reveals the card under it, so a
 * forward reference or a non-boolean parent would either throw or nest a field
 * under something that is never on or off.
 */
export function validateDependencies(settings: SettingSpec[] = SETTINGS): string[] {
  const errors: string[] = [];
  const indexOf = new Map<string, number>();
  settings.forEach((s, i) => indexOf.set(s.key, i));
  settings.forEach((s, i) => {
    if (!s.dependsOn) return;
    const parentIndex = indexOf.get(s.dependsOn);
    if (parentIndex === undefined) {
      errors.push(`${s.key} depends on ${s.dependsOn}, which no setting declares`);
      return;
    }
    const parent = settings[parentIndex];
    if (parent.type !== 'boolean') errors.push(`${s.key} depends on ${s.dependsOn}, which is not a boolean`);
    if (parentIndex > i) errors.push(`${s.key} depends on ${s.dependsOn}, declared later in the list`);
  });
  return errors;
}

