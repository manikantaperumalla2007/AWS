// Test harness for the job engine: MemoryStore, a recording outbound queue,
// a scripted LLM that records every request, a controllable clock, and the
// privacy checks every test runs at the end.

import { expect } from "vitest";
import {
  newSortKey,
  type InboundMessage,
  type JobEventRecord,
  type JobRecord,
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
  type MessageRecord,
  type OutboundMessage,
  type SiteEntry,
} from "@govagent/shared";
import { handleInstinctMessage, handleUserMessage, sweep } from "../../src/engine/index.js";
import type { EngineDeps, Logger, OutboundQueue } from "../../src/lib/ports.js";
import { MemoryStore } from "../../src/lib/store-memory.js";

export const START = Date.parse("2026-11-29T10:00:00.000Z");
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

export class FakeClock {
  constructor(private t = START) {}
  /** Every read moves time on 1 ms, so sort keys written in one step keep their order. */
  now(): Date {
    return new Date(this.t++);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export class FakeOutbound implements OutboundQueue {
  readonly sent: OutboundMessage[] = [];
  failNext = false;
  async send(message: OutboundMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("queue unavailable");
    }
    this.sent.push(structuredClone(message));
  }
  last(): OutboundMessage {
    const m = this.sent.at(-1);
    if (!m) throw new Error("nothing was sent to Instinct");
    return m;
  }
}

/** Returns queued outputs in order; throws when the script runs out. */
export class FakeLlm implements LlmClient {
  readonly provider = "gemini" as const;
  readonly modelId = "fake-model";
  readonly requests: LlmRequest[] = [];
  private readonly script: Array<string | Error> = [];

  reply(...outputs: Array<string | object | Error>): void {
    for (const o of outputs) this.script.push(typeof o === "string" || o instanceof Error ? o : JSON.stringify(o));
  }

  get unused(): number {
    return this.script.length;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(structuredClone(req));
    const next = this.script.shift();
    if (next === undefined) throw new Error("FakeLlm: no scripted response left");
    if (next instanceof Error) throw next;
    return { text: next, stopReason: "STOP" };
  }

  /** The JSON input (first user message) of a request; negative indexes count from the end. */
  input(i = -1): Record<string, unknown> {
    const req = this.requests.at(i);
    if (!req) throw new Error(`no LLM request ${i}`);
    return JSON.parse(req.messages[0]!.text) as Record<string, unknown>;
  }

  /** The chat lines of a planner or extractor request, as the LLM got them. */
  conversation(i = -1): string[] {
    return (this.input(i)["conversation"] as Array<{ text: string }>).map((m) => m.text);
  }

  /** Everything the LLM was ever shown. */
  allText(): string {
    return this.requests.map((r) => [r.system, ...r.messages.map((m) => m.text)].join("\n")).join("\n");
  }
}

export class MemoryLogger implements Logger {
  readonly lines: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
  info(message: string, data?: Record<string, unknown>): void {
    this.lines.push({ level: "info", message, ...(data ? { data } : {}) });
  }
  warn(message: string, data?: Record<string, unknown>): void {
    this.lines.push({ level: "warn", message, ...(data ? { data } : {}) });
  }
  error(message: string, data?: Record<string, unknown>): void {
    this.lines.push({ level: "error", message, ...(data ? { data } : {}) });
  }
}

export const PROFILE = {
  full_name: "Asha Verma",
  mobile: "9876543210",
  email: "asha.verma@example.com",
  address: "Flat 4B, Lotus Residency",
  consumer_number: "170012345678",
};

export const SITE: SiteEntry = {
  siteId: "elec_complaint_mh",
  authority: "State electricity distribution company",
  region: { state: "Maharashtra", districts: ["Pune"] },
  task_types: ["COMPLAINT", "STATUS_CHECK"],
  start_url: "https://example.gov.in/complaint",
  steps: ["Open 'Consumer Services'", "Choose 'Register Complaint'"],
  required_fields: ["full_name", "mobile", "consumer_number"],
  upload_limits: "",
  notes: "OTP goes to registered mobile",
  worksFromInstinct: false,
};

export function readyPlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "ready",
    message_to_user: "",
    language: "en",
    task_type: "COMPLAINT",
    goal: "File a complaint about a wrong electricity bill",
    authority: "State electricity distribution company",
    region: { state: "Maharashtra", district: "Pune", city: "Pune" },
    site_id: SITE.siteId,
    start_url: SITE.start_url,
    flow: ["LOGIN_OTP", "FILL", "SUBMIT", "RETRIEVE"],
    steps: SITE.steps,
    fields_needed: ["full_name", "mobile", "consumer_number"],
    missing_fields: [],
    free_text: { complaint: "The October bill is much higher than usual." },
    expected_output: "complaint number and status",
    ...overrides,
  };
}

export function sup(action: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { action, to_agent: "", to_user: "", verified: false, reason: `test: ${action}`, ...fields };
}

/** A second user, for two-user tests; every value differs from PROFILE. */
export const PROFILE_B = {
  full_name: "Ravi Kumar",
  mobile: "9123456780",
  email: "ravi.kumar@example.com",
  address: "House 12, Green Park",
  consumer_number: "170098765432",
};

/** Ends a job without a stop (payment handoff), so the lock is released at once. */
export const PAYMENT_READY = "PAYMENT_READY: Pay Rs 100 at https://pay.example.gov.in/p/1 Reference: APP99001";

const DEFAULT_REQUEST = "My electricity bill is wrong, please file a complaint";

export const DONE_JSON = '{"result":"Complaint registered","reference_id":"CMP-2026-7781","page_url":"https://example.gov.in/c","screenshots":["form","confirmation"],"notes":""}';

export class World {
  readonly store = new MemoryStore();
  readonly clock = new FakeClock();
  readonly outbound = new FakeOutbound();
  readonly llm = new FakeLlm();
  readonly log = new MemoryLogger();
  readonly deps: EngineDeps = {
    store: this.store,
    outbound: this.outbound,
    llm: async () => this.llm,
    clock: this.clock,
    log: this.log,
  };
  /** Must never reach the LLM, the job log or CloudWatch. */
  readonly secrets: string[] = [];
  /** Code-handled text (OTP/CAPTCHA/CONSENT/PAYMENT): must never reach the LLM. */
  readonly codeOnly: string[] = [];
  userId = "";
  conversationId = "";
  private wa = 0;

  static async create(profile: Record<string, string> = PROFILE): Promise<World> {
    const w = new World();
    await w.store.putSite(SITE);
    w.userId = await w.addUser(profile);
    w.conversationId = await w.addConversation(w.userId);
    w.secrets.push(...Object.values(profile));
    return w;
  }

  async addUser(profile: Record<string, string>): Promise<string> {
    const userId = `user-${this.store.users.size + 1}`;
    await this.store.putUser({ userId, profile: { ...profile }, createdAt: this.clock.now().toISOString() });
    return userId;
  }

  async addConversation(userId: string): Promise<string> {
    const conversationId = `conv-${this.store.conversations.size + 1}`;
    const at = this.clock.now().toISOString();
    await this.store.putConversation({
      conversationId,
      userId,
      language: null,
      activeJobId: null,
      contextStartSk: null,
      createdAt: at,
      updatedAt: at,
    });
    return conversationId;
  }

  /** What the api Lambda does with a user message: save it. Returns its sort key. */
  async saveUserMessage(text: string, conversationId = this.conversationId): Promise<string> {
    const sk = newSortKey(this.clock.now());
    await this.store.putMessage({ conversationId, sk, role: "user", text, attachments: [], jobId: null });
    return sk;
  }

  /** The process Lambda for a saved message (async invokes can arrive twice, or out of order). */
  async processMessage(messageSk: string, conversationId = this.conversationId): Promise<void> {
    await handleUserMessage(this.deps, { conversationId, messageSk });
  }

  async userSays(text: string, conversationId = this.conversationId): Promise<string> {
    const sk = await this.saveUserMessage(text, conversationId);
    await this.processMessage(sk, conversationId);
    return sk;
  }

  /** Every Instinct message handled, in order (for redelivery tests). */
  readonly inbound: InboundMessage[] = [];

  /** An Instinct message through the inbound Lambda; receivedAt defaults to now (the WhatsApp timestamp). */
  async instinctSays(text: string, image?: string, opts: { receivedAt?: string } = {}): Promise<void> {
    this.wa += 1;
    const msg: InboundMessage = {
      v: 1,
      waMessageId: `wamid.${this.wa}`,
      from: "instinct@s.whatsapp.net",
      receivedAt: opts.receivedAt ?? this.clock.now().toISOString(),
      text,
      image: image ? { s3Key: image, mimeType: "image/png" } : null,
    };
    this.inbound.push(msg);
    await handleInstinctMessage(this.deps, msg);
  }

  /** SQS delivers an earlier message again (at-least-once). */
  async redeliver(i = -1): Promise<void> {
    const msg = this.inbound.at(i);
    if (!msg) throw new Error(`no inbound message ${i}`);
    await handleInstinctMessage(this.deps, structuredClone(msg));
  }

  async sweep(): Promise<void> {
    await sweep(this.deps);
  }

  /** Plans and starts a job from a ready plan; returns its id. */
  async startJob(conversationId = this.conversationId, text = DEFAULT_REQUEST): Promise<string> {
    return this.startJobWithPlan({}, text, conversationId);
  }

  /** startJob with changes to the ready plan (another task_type, flow, free_text...). */
  async startJobWithPlan(plan: Record<string, unknown>, text = DEFAULT_REQUEST, conversationId = this.conversationId): Promise<string> {
    this.llm.reply(readyPlan(plan));
    await this.userSays(text, conversationId);
    const jobId = (await this.store.getConversation(conversationId))?.activeJobId;
    if (!jobId) throw new Error("no job was created");
    return jobId;
  }

  /** DONE, then its two screenshots: the supervisor runs when the second arrives. */
  async doneWithScreenshots(jobId: string, done = DONE_JSON): Promise<void> {
    await this.instinctSays(`DONE: ${done}`);
    await this.instinctSays("", `jobs/${jobId}/form.png`);
    await this.instinctSays("", `jobs/${jobId}/confirmation.png`);
  }

  /** A second user with their own conversation and request (its values join the privacy checks). */
  async startJobForNewUser(profile: Record<string, string> = PROFILE_B): Promise<{ conversationId: string; jobId: string }> {
    this.secrets.push(...Object.values(profile));
    const conversationId = await this.addConversation(await this.addUser(profile));
    const jobId = await this.startJob(conversationId, "My bill is wrong, please file a complaint");
    return { conversationId, jobId };
  }

  async job(jobId: string): Promise<JobRecord> {
    const job = await this.store.getJob(jobId);
    if (!job) throw new Error(`job ${jobId} not found`);
    return job;
  }

  async events(jobId: string): Promise<JobEventRecord[]> {
    return this.store.listEvents(jobId);
  }

  async kinds(jobId: string): Promise<string[]> {
    return (await this.events(jobId)).map((e) => e.kind);
  }

  async event(jobId: string, kind: string): Promise<JobEventRecord> {
    const e = (await this.events(jobId)).filter((x) => x.kind === kind).at(-1);
    if (!e) throw new Error(`no ${kind} event on ${jobId}`);
    return e;
  }

  async messages(conversationId = this.conversationId): Promise<MessageRecord[]> {
    return this.store.listMessages(conversationId);
  }

  async assistantTexts(conversationId = this.conversationId): Promise<string[]> {
    return (await this.messages(conversationId)).filter((m) => m.role === "assistant").map((m) => m.text);
  }

  async lastAssistant(conversationId = this.conversationId): Promise<MessageRecord> {
    const m = (await this.messages(conversationId)).filter((x) => x.role === "assistant").at(-1);
    if (!m) throw new Error("no assistant message");
    return m;
  }

  /** Privacy rules (PRD Section 7, Section 5.2), checked after every test. */
  async assertPrivacy(): Promise<void> {
    const llmText = this.llm.allText();
    const events = JSON.stringify([...this.store.events.values()].flat());
    const logs = JSON.stringify(this.log.lines);
    for (const s of this.secrets) {
      expect(llmText, `LLM saw "${s}"`).not.toContain(s);
      expect(events, `job log holds "${s}"`).not.toContain(s);
      expect(logs, `CloudWatch log holds "${s}"`).not.toContain(s);
    }
    for (const s of this.codeOnly) expect(llmText, `LLM saw code-only text "${s}"`).not.toContain(s);
    for (const req of this.llm.requests) {
      if (req.system.startsWith("You supervise")) {
        const input = JSON.parse(req.messages[0]!.text) as { latest_event: { kind: string; meta?: { needType?: string } } };
        expect(["PAYMENT_READY"]).not.toContain(input.latest_event.kind);
        expect(["OTP", "CAPTCHA", "CONSENT", "PAYMENT"]).not.toContain(input.latest_event.meta?.needType);
      }
    }
  }
}
