// CLI chat client (PRD Phase 3): stands in for the future UI.
//
//   npm run chat                                   # interactive REPL
//   npm run chat -- --say "my electricity bill is wrong" --wait 90
//   npm run chat -- --say "123456" --wait 120       # e.g. answer an OTP request
//   npm run chat -- --wait 60                      # just listen for replies
//   npm run chat -- --new --profile-file ./other.env
//
// Creates a user from the PROFILE_* variables in .env.local (dummy data only)
// and a conversation, and remembers both in .govagent-session.json. The API
// URL comes from the GovAgentStack outputs (or GOVAGENT_API_URL) and the key
// from SSM /govagent/api-key (or GOVAGENT_API_KEY); the key is never printed.

import { clearLine, cursorTo } from "node:readline";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { ApiError, createApiClient, type ApiClient } from "./lib/api-client.js";
import {
  CHAT_HELP,
  formatAssistantMessage,
  loadSession,
  parseCommand,
  profileHash,
  profileSyncPatch,
  replySettled,
  saveSession,
  waitForReplies,
  type ChatSession,
  type WaitOptions,
} from "./lib/chat-session.js";
import { loadLocalEnv, profileFromEnv } from "./lib/env-file.js";
import { colourEnabled, formatEventLine, makePalette, oneLine, type Palette } from "./lib/format.js";
import { LOCAL_ENV_FILE, SESSION_FILE } from "./lib/paths.js";

const POLL_MS = 1500;
const QUIET_MS = 5000;
const DEFAULT_WAIT_S = 60;

const USAGE = `Usage: npm run chat -- [--say "<text>" ...] [--wait <seconds>] [--new] [--profile-file <path>]
  (no options)          interactive REPL; type /help inside it
  --say <text>          send a message (repeatable), then exit
  --wait <seconds>      after each --say, wait up to this long for replies (default ${DEFAULT_WAIT_S});
                        stops early 5 s after the job ends or asks you something.
                        Alone: just listen, stopping 5 s after the last reply.
  --new                 new user and conversation instead of the saved session
  --profile-file <p>    read PROFILE_* from this file instead of .env.local`;

class Chat {
  private polling = false;
  /** sk of the latest assistant message printed, to tell replies from older messages. */
  private lastReplySk: string | null = null;

  constructor(
    private readonly api: ApiClient,
    private readonly p: Palette,
    private session: ChatSession,
    /** Swapped by the REPL so replies print above the prompt. */
    public print: (line: string) => void,
  ) {}

  /** Reuses the saved session for this API, or creates a user and a conversation. */
  static async open(
    api: ApiClient,
    p: Palette,
    print: (line: string) => void,
    opts: { forceNew: boolean; profile: Record<string, string> },
  ): Promise<Chat> {
    const saved = opts.forceNew ? null : await loadSession(SESSION_FILE);
    if (saved && saved.apiUrl === api.baseUrl) {
      const chat = new Chat(api, p, saved, print);
      if (await chat.resume(opts.profile)) return chat;
    }
    const { userId } = await api.createUser(opts.profile);
    const { conversationId } = await api.createConversation(userId);
    const fields = Object.keys(opts.profile).sort();
    print(p.dim(`New user ${userId} (profile fields: ${fields.join(", ") || "none"}), conversation ${conversationId}.`));
    const chat = new Chat(
      api,
      p,
      {
        apiUrl: api.baseUrl,
        userId,
        conversationId,
        cursor: null,
        lastJobId: null,
        profileHash: profileHash(opts.profile),
        profileFields: fields,
      },
      print,
    );
    await chat.save();
    return chat;
  }

  /** False if the saved user or conversation no longer exists. */
  private async resume(profile: Record<string, string>): Promise<boolean> {
    try {
      if (this.session.profileHash !== profileHash(profile)) {
        const patch = profileSyncPatch(this.session.profileFields, profile);
        if (Object.keys(patch).length > 0) await this.api.updateProfile(this.session.userId, patch);
        this.session.profileHash = profileHash(profile);
        this.session.profileFields = Object.keys(profile).sort();
        await this.save();
        this.print(this.p.dim("Profile updated from the env file."));
      }
      this.print(this.p.dim(`Resuming conversation ${this.session.conversationId} (user ${this.session.userId}). --new or /new starts over.`));
      await this.poll(true);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        this.print(this.p.dim("Saved session not found on the server, starting a new one."));
        return false;
      }
      throw err;
    }
  }

  get lastJobId(): string | null {
    return this.session.lastJobId;
  }

  private async save(): Promise<void> {
    await saveSession(SESSION_FILE, this.session);
  }

  /**
   * Prints assistant messages after the cursor and advances it. Returns how
   * many were printed. Your own messages are not echoed back.
   */
  async poll(unseen = false): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      let printed = 0;
      for (;;) {
        const res = await this.api.listMessages(this.session.conversationId, this.session.cursor);
        if (res.messages.length === 0) break;
        for (const m of res.messages) {
          if (m.jobId) this.session.lastJobId = m.jobId;
          if (m.role !== "assistant") continue;
          if (unseen && printed === 0) this.print(this.p.dim("(arrived since your last run)"));
          this.print(formatAssistantMessage(m, this.p));
          this.lastReplySk = m.sk;
          printed++;
        }
        const next = res.cursor ?? res.messages[res.messages.length - 1]!.sk;
        if (next === this.session.cursor) break;
        this.session.cursor = next;
        await this.save();
      }
      return printed;
    } finally {
      this.polling = false;
    }
  }

  /** Sends a message; returns its sort key. */
  async say(text: string): Promise<string> {
    return (await this.api.postMessage(this.session.conversationId, text)).sk;
  }

  /** True once the answer to the message with this sk is complete (see replySettled). */
  replySettled(sentSk: string): Promise<boolean> {
    return replySettled(sentSk, this.lastReplySk, this.session.lastJobId, async (jobId) => (await this.api.getJob(jobId)).status);
  }

  async setField(field: string, value: string | null): Promise<void> {
    const res = await this.api.updateProfile(this.session.userId, { [field]: value });
    this.print(`Saved. Profile fields: ${res.profileFields.join(", ") || "none"}`);
  }

  async newConversation(): Promise<void> {
    const { conversationId } = await this.api.createConversation(this.session.userId);
    this.session = { ...this.session, conversationId, cursor: null, lastJobId: null };
    await this.save();
    this.print(this.p.dim(`New conversation ${conversationId}.`));
  }

  async showJob(): Promise<void> {
    const jobId = this.session.lastJobId;
    if (!jobId) return this.print("No job yet in this conversation.");
    const j = await this.api.getJob(jobId);
    const lines = [
      `${this.p.bold(`Job ${j.jobId}`)}  ${j.status}${j.pending ? `  (waiting for ${j.pending.type} since ${j.pending.askedAt})` : ""}`,
      `goal: ${j.plan.goal}`,
      `site: ${j.plan.start_url ?? "(agent finds it)"} | ${j.plan.authority}`,
      `stages: ${j.stagesSent.join(", ") || "none"}   exchanges: ${j.counters.routerExchanges}  help: ${j.counters.helpCount}  retries: ${j.counters.retryCount}`,
      ...(j.result ? [`result: ${oneLine(JSON.stringify(j.result), 300)}`] : []),
      ...(j.failure ? [`failure: ${j.failure.code}${j.failure.reason ? `: ${j.failure.reason}` : ""}`] : []),
      ...j.screenshots.map((s) => `screenshot: ${s.url}`),
    ];
    this.print(lines.join("\n"));
  }

  async showEvents(): Promise<void> {
    const jobId = this.session.lastJobId;
    if (!jobId) return this.print("No job yet in this conversation.");
    let after: string | null = null;
    for (;;) {
      const res = await this.api.listJobEvents(jobId, after);
      for (const e of res.events) this.print(formatEventLine(e, this.p));
      if (res.events.length === 0 || !res.cursor || res.cursor === after) break;
      after = res.cursor;
    }
  }
}

function parseWait(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_WAIT_S;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--wait needs a positive number of seconds, got "${raw}"`);
  return n;
}

async function nonInteractive(chat: Chat, says: string[], waitS: number, p: Palette): Promise<void> {
  const wait = (extra: Pick<WaitOptions, "settled"> = {}) =>
    waitForReplies(() => chat.poll(), { waitMs: waitS * 1000, quietMs: QUIET_MS, pollMs: POLL_MS, ...extra });
  for (const text of says) {
    console.log(`${p.bold(p.green("you>"))} ${text}`);
    const sentSk = await chat.say(text);
    // The quiet rule alone would quit in the silent gaps between a job's replies, before its final message.
    if ((await wait({ settled: () => chat.replySettled(sentSk) })) === 0) console.log(p.dim(`(no reply within ${waitS} s)`));
  }
  if (says.length === 0 && (await wait()) === 0) console.log(p.dim(`(no new messages within ${waitS} s)`));
  if (chat.lastJobId) console.log(p.dim(`latest job: ${chat.lastJobId}  (npm run watch-job -- ${chat.lastJobId})`));
}

async function repl(chat: Chat, p: Palette): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: `${p.bold(p.green("you>"))} ` });
  // Replies arrive while the user may be typing: print above the prompt, then redraw it.
  // Without a terminal (piped input) there is no prompt to redraw.
  const tty = Boolean(process.stdout.isTTY);
  const prompt = () => {
    if (tty) rl.prompt(true);
  };
  const printAbove = (line: string) => {
    if (tty) {
      clearLine(process.stdout, 0);
      cursorTo(process.stdout, 0);
    }
    console.log(line);
    prompt();
  };
  chat.print = printAbove;
  const timer = setInterval(() => {
    chat.poll().catch((err: unknown) => printAbove(p.red(`poll failed: ${(err as Error).message}`)));
  }, POLL_MS);
  console.log(p.dim("Type a message, or /help."));
  prompt();
  try {
    for await (const line of rl) {
      const cmd = parseCommand(line);
      try {
        switch (cmd.type) {
          case "say":
            await chat.say(cmd.text);
            break;
          case "set":
            await chat.setField(cmd.field, cmd.value);
            break;
          case "unset":
            await chat.setField(cmd.field, null);
            break;
          case "job":
            await chat.showJob();
            break;
          case "events":
            await chat.showEvents();
            break;
          case "new":
            await chat.newConversation();
            break;
          case "help":
            printAbove(CHAT_HELP);
            break;
          case "invalid":
            printAbove(cmd.message);
            break;
          case "quit":
            rl.close();
            return;
          case "empty":
            break;
        }
      } catch (err) {
        printAbove(p.red((err as Error).message));
      }
      prompt();
    }
  } finally {
    clearInterval(timer);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      say: { type: "string", multiple: true },
      wait: { type: "string" },
      new: { type: "boolean", default: false },
      "profile-file": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return console.log(USAGE);
  const waitS = parseWait(values.wait);
  const p = makePalette(colourEnabled());

  const envPath = values["profile-file"] ?? LOCAL_ENV_FILE;
  const vars = await loadLocalEnv(envPath);
  if (!vars && values["profile-file"]) throw new Error(`Profile file not found: ${envPath}`);
  if (!vars) console.log(p.yellow("No .env.local found: using an empty profile. Copy .env.local.example to .env.local."));
  const { profile, vaultOnly, invalid } = profileFromEnv(vars ?? {});
  for (const k of vaultOnly) console.log(p.yellow(`${k} ignored: ID numbers are never stored; they stay in the agent's own vault.`));
  for (const k of invalid) console.log(p.yellow(`${k} ignored: not a valid profile field name.`));

  const api = await createApiClient();
  const chat = await Chat.open(api, p, (line) => console.log(line), { forceNew: values.new, profile });

  if (values.say || values.wait !== undefined) await nonInteractive(chat, values.say ?? [], waitS, p);
  else await repl(chat, p);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`chat: ${(err as Error).message}`);
    process.exit(1);
  },
);
