// Offline demo backend. Implements the same Api as the real server, entirely in
// the browser, so the UI can be tried (and demoed) with no AWS, no WhatsApp
// bridge and no real websites. Like scripts/fake-instinct.ts, it plays a fixed
// script; nothing it does reaches any government site.
//
// The script is a queue of timed steps stored with the rest of the state in
// localStorage. Each API call first runs every step that is due, so a reload
// simply picks up where it left off.

import { REC } from "./rec";
import { load, save } from "./storage";
import {
  ApiError,
  type Api,
  type ApiJobEvent,
  type ApiMessage,
  type JobEventsResponse,
  type JobPlan,
  type JobResponse,
  type JobStatus,
  type ListMessagesResponse,
  type PendingType,
  type Profile,
} from "./types";

const DB_KEY = "saathi.demo.db";

type Kind = "COMPLAINT_OTP" | "COMPLAINT_CONSENT" | "COMPLAINT_CAPTCHA" | "PAYMENT" | "INFO" | "STATUS_CHECK" | "CHALLAN";
type Tongue = "en" | "hinglish";
type Shot = "form" | "confirmation" | "result" | "captcha" | "payment" | "challan_form" | "challan_list";

// The payment hand-off: Saathi never pays, it tells the person where to.
const PAY_AMOUNT = "450";
const PAY_LINK = "https://example.gov.in/pay";
/** The one payment whose website gives no amount or link, only a reference. */
const PAY_NO_LINK = "Traffic fine";

// The challan lookup: Saathi reads what is pending and says where to pay. It never pays.
const CHALLAN_LINK = "https://echallan.parivahan.gov.in/";

interface Challan {
  no: string;
  date: string;
  offence: string;
  /** The offence in Hinglish. */
  offenceHl: string;
  place: string;
  amount: number;
}

/** The two challans every lookup "finds". Sample data made up for the demo: no real record is read. */
function challansFor(vehicle: string): Challan[] {
  const code = /^[A-Z]{2}/.exec(vehicle)?.[0] ?? "DL";
  const haryana = code === "HR";
  return [
    { no: `${code}2609142600371`, date: "14 Sep 2026", offence: "Over-speeding", offenceHl: "Over-speeding", place: haryana ? "Sohna Road, Gurugram" : "Ring Road", amount: 2000 },
    { no: `${code}2611032600958`, date: "03 Nov 2026", offence: "Parking in a no-parking zone", offenceHl: "No-parking zone mein parking", place: haryana ? "Sector 29, Gurugram" : "Station Road", amount: 500 },
  ];
}

const rupees = (n: number) => `Rs ${n.toLocaleString("en-IN")}`;

/** The state a number plate belongs to, from its first two letters. */
const VEHICLE_STATES: Record<string, string> = {
  AN: "Andaman and Nicobar Islands",
  AP: "Andhra Pradesh",
  AR: "Arunachal Pradesh",
  AS: "Assam",
  BR: "Bihar",
  CG: "Chhattisgarh",
  CH: "Chandigarh",
  DD: "Dadra and Nagar Haveli and Daman and Diu",
  DL: "Delhi",
  GA: "Goa",
  GJ: "Gujarat",
  HP: "Himachal Pradesh",
  HR: "Haryana",
  JH: "Jharkhand",
  JK: "Jammu and Kashmir",
  KA: "Karnataka",
  KL: "Kerala",
  LA: "Ladakh",
  LD: "Lakshadweep",
  MH: "Maharashtra",
  ML: "Meghalaya",
  MN: "Manipur",
  MP: "Madhya Pradesh",
  MZ: "Mizoram",
  NL: "Nagaland",
  OD: "Odisha",
  OR: "Odisha",
  PB: "Punjab",
  PY: "Puducherry",
  RJ: "Rajasthan",
  SK: "Sikkim",
  TG: "Telangana",
  TN: "Tamil Nadu",
  TR: "Tripura",
  TS: "Telangana",
  UA: "Uttarakhand",
  UK: "Uttarakhand",
  UP: "Uttar Pradesh",
  WB: "West Bengal",
};

/** The vehicle number in a message (HR26AB1234, HR 26 AB 1234, HR-26-AB-1234, or a BH-series number), without spaces; "" if there is none. */
function vehicleIn(text: string): string {
  const m = /\b[a-z]{2}[\s-]?\d{1,2}[\s-]?[a-z]{1,3}[\s-]?\d{4}\b/i.exec(text) ?? /\b\d{2}[\s-]?bh[\s-]?\d{4}[\s-]?[a-z]{1,2}\b/i.exec(text);
  return m ? m[0].replace(/[\s-]/g, "").toUpperCase() : "";
}

interface StoredMessage extends Omit<ApiMessage, "attachments" | "createdAt"> {
  shots: string[];
}
interface StoredJob extends Omit<JobResponse, "screenshots"> {
  shots: string[];
  kind: Kind;
  tongue: Tongue;
  ref: string;
  freeText: string;
  /** Which certificate, what is being paid for, or the vehicle number of a challan lookup (jobs saved before these scenarios have none). */
  topic?: string;
}
interface Conv {
  userId: string;
  activeJobId: string | null;
  draft: { kind: Kind; text: string } | null;
  tongue: Tongue;
}
interface Step {
  at: number;
  jobId: string;
  name: string;
}
interface Db {
  seq: number;
  lastMs: number;
  users: Record<string, Profile>;
  convs: Record<string, Conv>;
  messages: Record<string, StoredMessage[]>;
  jobs: Record<string, StoredJob>;
  events: Record<string, ApiJobEvent[]>;
  steps: Step[];
}

const empty = (): Db => ({ seq: 0, lastMs: 0, users: {}, convs: {}, messages: {}, jobs: {}, events: {}, steps: [] });

const uuid = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));

const ALPHA = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const rand = (n: number) => Array.from({ length: n }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join("");

export class DemoApi implements Api {
  readonly mode = "demo" as const;
  private db: Db = load<Db>(DB_KEY, empty());

  static reset(): void {
    save(DB_KEY, null);
  }

  // ---------------------------------------------------------------- helpers

  private persist() {
    save(DB_KEY, this.db);
  }

  private sk(at = Date.now()): string {
    const ms = Math.max(at, this.db.lastMs + 1);
    this.db.lastMs = ms;
    this.db.seq += 1;
    return `${new Date(ms).toISOString()}#${String(this.db.seq).padStart(8, "0")}`;
  }

  private say(cid: string, text: string, jobId: string | null, shots: string[] = [], at?: number) {
    (this.db.messages[cid] ??= []).push({ sk: this.sk(at), role: "assistant", text, jobId, shots });
  }

  private log(jobId: string, from: string, kind: string, text: string, meta: Record<string, unknown> = {}, at?: number) {
    const sk = this.sk(at);
    (this.db.events[jobId] ??= []).push({ sk, at: sk.split("#")[0]!, from, kind, text, meta });
  }

  private schedule(jobId: string, base: number, plan: [number, string][]) {
    for (const [sec, name] of plan) this.db.steps.push({ at: base + sec * 1000, jobId, name });
  }

  private setJob(job: StoredJob, patch: Partial<StoredJob>, at: number) {
    Object.assign(job, patch, { updatedAt: new Date(at).toISOString() });
  }

  /** Runs every scheduled step that is due, in time order. */
  private advance() {
    const now = Date.now();
    let ran = false;
    for (;;) {
      this.db.steps.sort((a, b) => a.at - b.at);
      const next = this.db.steps[0];
      if (!next || next.at > now) break;
      this.db.steps.shift();
      const job = this.db.jobs[next.jobId];
      if (job) this.runStep(job, next.name, next.at);
      ran = true;
    }
    if (ran) this.persist();
  }

  // ---------------------------------------------------------------- Api

  async ping() {}

  async createUser(profile: Profile) {
    const userId = uuid();
    this.db.users[userId] = { ...profile };
    this.persist();
    return { userId };
  }

  async updateProfile(userId: string, patch: Record<string, string | null>) {
    const p = this.db.users[userId];
    if (!p) throw new ApiError(404, { error: "user not found" });
    for (const [k, v] of Object.entries(patch)) {
      if (v == null || v === "") delete p[k];
      else p[k] = v;
    }
    this.persist();
    return { userId, profileFields: Object.keys(p).sort() };
  }

  async createConversation(userId: string) {
    if (!this.db.users[userId]) throw new ApiError(404, { error: "user not found" });
    const conversationId = uuid();
    this.db.convs[conversationId] = { userId, activeJobId: null, draft: null, tongue: "en" };
    this.db.messages[conversationId] = [];
    this.persist();
    return { conversationId };
  }

  async postMessage(cid: string, text: string) {
    this.advance();
    const conv = this.db.convs[cid];
    if (!conv) throw new ApiError(404, { error: "conversation not found" });
    const now = Date.now();
    const sk = this.sk(now);
    (this.db.messages[cid] ??= []).push({ sk, role: "user", text, jobId: conv.activeJobId, shots: [] });
    this.handleUser(cid, conv, text, now);
    this.persist();
    return { accepted: true as const, sk };
  }

  async listMessages(cid: string, after?: string | null): Promise<ListMessagesResponse> {
    this.advance();
    const list = this.db.messages[cid];
    if (!list) throw new ApiError(404, { error: "conversation not found" });
    const fresh = list.filter((m) => !after || m.sk > after).slice(0, 100);
    const messages = fresh.map((m) => ({
      sk: m.sk,
      role: m.role,
      text: m.text,
      jobId: m.jobId,
      createdAt: m.sk.split("#")[0]!,
      attachments: m.shots.map((key) => ({ key, url: this.shotUrl(key) })),
    }));
    return { messages, cursor: fresh.at(-1)?.sk ?? after ?? null };
  }

  async getJob(jobId: string): Promise<JobResponse> {
    this.advance();
    const j = this.db.jobs[jobId];
    if (!j) throw new ApiError(404, { error: "job not found" });
    const { shots, kind: _k, tongue: _t, ref: _r, freeText: _f, topic: _p, ...rest } = j;
    return structuredClone({ ...rest, screenshots: shots.map((key) => ({ key, url: this.shotUrl(key) })) });
  }

  async listJobEvents(jobId: string, after?: string | null): Promise<JobEventsResponse> {
    this.advance();
    const list = this.db.events[jobId] ?? [];
    const events = list.filter((e) => !after || e.sk > after);
    return { jobId, events: structuredClone(events), cursor: events.at(-1)?.sk ?? after ?? null };
  }

  // ---------------------------------------------------------------- the "router"

  private handleUser(cid: string, conv: Conv, text: string, now: number) {
    const job = conv.activeJobId ? this.db.jobs[conv.activeJobId] : undefined;
    if (job && !["DONE", "FAILED", "ABORTED"].includes(job.status)) {
      // Until the captcha picture is on screen, a message can't be its answer (it gets the holding reply).
      if (job.status === "WAITING_USER" && job.pending && !this.awaitingImage(job)) return this.answerPending(job, text, now);
      this.log(job.jobId, "user", "USER_WHILE_RUNNING", text, {}, now);
      this.say(cid, conv.tongue === "hinglish" ? HL.holding : EN.holding, job.jobId, [], now + 700);
      return;
    }
    conv.activeJobId = null;
    const tongue = conv.draft ? conv.tongue : detectTongue(text);
    conv.tongue = tongue;
    const T = tongue === "hinglish" ? HL : EN;
    const reply = now + 1400 + Math.random() * 700;
    const lower = text.toLowerCase();

    // A challan lookup waits for the number plate. (A reply that is plainly another request is taken as that request.)
    if (conv.draft?.kind === "CHALLAN" && !vehicleIn(`${conv.draft.text} ${text}`)) {
      const other = classify(lower);
      if (!other || other === "CHALLAN") {
        this.say(cid, T.clarify_vehicle, null, [], reply);
        return;
      }
      conv.draft = null;
    }
    if (conv.draft) {
      const draft = conv.draft;
      conv.draft = null;
      return this.planOrAsk(cid, conv, draft.kind, `${draft.text} ${text}`, reply);
    }
    if (/\b(weather|joke|cricket|movie|recipe|song|poem|stock|bitcoin|shayari)\b/.test(lower)) {
      this.say(cid, T.out_of_scope, null, [], reply);
      return;
    }
    const kind = classify(lower);
    if (!kind) {
      this.say(cid, T.clarify_what, null, [], reply);
      return;
    }
    const profile = this.db.users[conv.userId] ?? {};
    if (kind === "STATUS_CHECK" && !/[a-z]*\d{4,}/i.test(text)) {
      conv.draft = { kind, text };
      this.say(cid, T.clarify_ref, null, [], reply);
      return;
    }
    if (kind === "CHALLAN" && !vehicleIn(text)) {
      conv.draft = { kind, text };
      this.say(cid, T.clarify_vehicle, null, [], reply);
      return;
    }
    // (A challan lookup is never asked for the place: the number plate carries the state.)
    if (kind !== "INFO" && kind !== "STATUS_CHECK" && kind !== "CHALLAN" && !profile.state && !mentionsPlace(lower)) {
      conv.draft = { kind, text };
      this.say(cid, T.clarify_place, null, [], reply);
      return;
    }
    this.planOrAsk(cid, conv, kind, text, reply);
  }

  /** Like the real engine: a plan whose details aren't all saved asks for them first. */
  private planOrAsk(cid: string, conv: Conv, kind: Kind, text: string, at: number) {
    const profile = this.db.users[conv.userId] ?? {};
    const missing = makePlan(kind, text, profile).fields_needed.filter((f) => !profile[f]?.trim());
    if (!missing.length) return this.startJob(cid, conv, kind, text, at);
    conv.draft = { kind, text };
    const labels = missing.map((f) => f.replace(/_+/g, " "));
    const hl = conv.tongue === "hinglish";
    const joined = labels.length <= 1 ? labels.join("") : `${labels.slice(0, -1).join(", ")} ${hl ? "aur" : "and"} ${labels.at(-1)}`;
    this.say(cid, hl ? `Iske liye kuch details chahiye: ${joined}. Bhej doge?` : `To do this I need a few details: ${joined}. Can you send them?`, null, [], at);
  }

  private startJob(cid: string, conv: Conv, kind: Kind, text: string, at: number) {
    const profile = this.db.users[conv.userId] ?? {};
    const jobId = `J${rand(5)}`;
    const iso = new Date(at).toISOString();
    const plan = makePlan(kind, text, profile);
    const job: StoredJob = {
      jobId,
      conversationId: cid,
      status: "SENT",
      plan,
      pending: null,
      counters: { routerExchanges: 0, helpCount: 0, retryCount: 0 },
      stagesSent: ["started"],
      result: null,
      failure: null,
      createdAt: iso,
      updatedAt: iso,
      shots: [],
      kind,
      tongue: conv.tongue,
      ref: `SIM-${rand(5)}`,
      freeText: freeTextFor(kind, text),
      topic: topicFor(kind, text),
    };
    this.db.jobs[jobId] = job;
    conv.activeJobId = jobId;
    this.log(jobId, "router", "PLAN", plan.goal, { task_type: plan.task_type, site_id: null, flow: plan.flow, fields_needed: plan.fields_needed }, at);
    this.log(jobId, "system", "LOCK_ACQUIRED", "", {}, at);
    this.log(jobId, "system", "TASK_SENT", taskTemplate(jobId, plan, job.freeText), {}, at);
    this.say(cid, job.tongue === "hinglish" ? HL.started : EN.started, jobId, [], at);
    this.log(jobId, "system", "STAGE", "started", {}, at);

    const plans: Record<Kind, [number, string][]> = {
      COMPLAINT_OTP: [[2.5, "open"], [5, "login"], [7.5, "ask_otp"]],
      COMPLAINT_CONSENT: [[2.5, "open"], [5.5, "fill"], [9, "ask_consent"]],
      COMPLAINT_CAPTCHA: [[2.5, "open"], [5.5, "fill"], [9, "ask_captcha"]],
      PAYMENT: [[2.5, "open"], [5.5, "fill"], [8.5, "shot_payment"], [9.5, "pay_ready"]],
      INFO: [[2.5, "search"], [5.5, "improvise"], [8, "shot_result"], [8.6, "done"], [11, "final"]],
      STATUS_CHECK: [[2.5, "search"], [6, "shot_result"], [6.6, "done"], [9, "final"]],
      CHALLAN: [[2.5, "open"], [5, "fill"], [9, "shot_challan_form"], [11, "ask_otp"]],
    };
    this.schedule(jobId, at, plans[kind]);
  }

  private answerPending(job: StoredJob, text: string, now: number) {
    const type = job.pending!.type;
    this.setJob(job, { status: "RUNNING", pending: null }, now);
    if (type === "OTP") {
      this.log(job.jobId, "user", "USER_REPLY", "OTP: [hidden]", { sensitive: true }, now);
      this.log(job.jobId, "system", "FORWARDED", "", { type: "OTP" }, now);
      if (job.kind === "CHALLAN") {
        this.schedule(job.jobId, now, [[1.5, "otp_ok"], [3, "shot_challan_list"], [3.5, "done"], [5, "final"]]);
        return;
      }
      this.schedule(job.jobId, now, [[2.5, "logged_in"], [5, "fill"], [8.5, "confirm"], [11.5, "shot_form"], [13, "shot_conf"], [13.6, "done"], [16, "final"]]);
      return;
    }
    if (type === "CONSENT") {
      const yes = isYes(text);
      this.log(job.jobId, "user", "USER_REPLY", text, {}, now);
      this.log(job.jobId, "system", "FORWARDED", "", { type: "CONSENT", agreed: yes }, now);
      if (yes) this.schedule(job.jobId, now, [[2, "submit"], [5, "shot_form"], [6.5, "shot_conf"], [7.1, "done"], [9.5, "final"]]);
      else this.schedule(job.jobId, now, [[2.5, "declined"], [4.5, "final_declined"]]);
      return;
    }
    if (type === "CAPTCHA") {
      // Any answer is accepted. Like an OTP, what was typed never goes in the log.
      this.log(job.jobId, "user", "USER_REPLY", "Captcha text: [hidden]", { sensitive: true }, now);
      this.log(job.jobId, "system", "FORWARDED", "Captcha text: [hidden]", { type: "CAPTCHA", sensitive: true }, now);
      this.schedule(job.jobId, now, [[2.5, "submit"], [5.5, "shot_form"], [7, "shot_conf"], [7.6, "done"], [10, "final"]]);
      return;
    }
    this.log(job.jobId, "user", "USER_ANSWER", text, {}, now);
  }

  /** A captcha was asked for but its picture has not been shown yet. */
  private awaitingImage(job: StoredJob): boolean {
    return job.pending?.type === "CAPTCHA" && this.db.steps.some((s) => s.jobId === job.jobId && s.name === "captcha_image");
  }

  private stage(job: StoredJob, stage: string, at: number) {
    if (job.stagesSent.includes(stage)) return;
    job.stagesSent.push(stage);
    const T = job.tongue === "hinglish" ? HL : EN;
    const text = { logging_in: T.logging_in, filling: T.filling, submitting: T.submitting }[stage];
    if (text) this.say(job.conversationId, text, job.jobId, [], at);
    this.log(job.jobId, "system", "STAGE", stage, {}, at);
  }

  private wait(job: StoredJob, type: PendingType, prompt: string, at: number, shots: string[] = []) {
    this.say(job.conversationId, prompt, job.jobId, shots, at);
    this.setJob(job, { status: "WAITING_USER", pending: { type, askedAt: new Date(at).toISOString() } }, at);
  }

  private shot(job: StoredJob, kind: Shot, at: number): string {
    const key = `demo/${job.jobId}/${kind}.svg`;
    job.shots.push(key);
    this.log(job.jobId, "instinct", "IMAGE", "", { s3Key: key }, at);
    return key;
  }

  /** `byRouter` is false for endings the engine's code decides by itself (the payment hand-off). */
  private end(job: StoredJob, status: JobStatus, text: string, at: number, extra: Partial<StoredJob> = {}, byRouter = true) {
    this.say(job.conversationId, text, job.jobId, status === "DONE" ? [...job.shots] : [], at);
    this.setJob(job, { status, pending: null, ...extra }, at);
    if (byRouter) this.log(job.jobId, "router", "FINAL_TO_USER", text, {}, at);
    this.log(job.jobId, "system", "LOCK_RELEASED", "", {}, at + 1);
    const conv = this.db.convs[job.conversationId];
    if (conv && conv.activeJobId === job.jobId) conv.activeJobId = null;
  }

  private runStep(job: StoredJob, name: string, at: number) {
    const T = job.tongue === "hinglish" ? HL : EN;
    const p = this.db.users[this.db.convs[job.conversationId]?.userId ?? ""] ?? {};
    const last4 = (p.mobile ?? "9000004821").replace(/\D/g, "").slice(-4) || "4821";
    const ins = (kind: string, text: string, meta: Record<string, unknown> = {}) => this.log(job.jobId, "instinct", kind, text, meta, at);
    const running = () => job.status === "SENT" && this.setJob(job, { status: "RUNNING" }, at);
    const page = job.kind === "COMPLAINT_CAPTCHA" ? "application" : job.kind === "PAYMENT" ? "payment" : job.kind === "CHALLAN" ? "challan status" : "complaint";
    switch (name) {
      case "open":
        running();
        ins("STATUS", `STATUS: Opened the ${job.plan.authority} ${page} page.`);
        break;
      case "search":
        running();
        ins("STATUS", "STATUS: Searching the official website.");
        break;
      case "improvise":
        ins("IMPROVISED", "IMPROVISED: The site's search was down, used the 'Contact us' page from the footer instead.");
        break;
      case "login":
        ins("STATUS", "STATUS: Logging in with the registered mobile number.");
        this.stage(job, "logging_in", at);
        break;
      case "ask_otp":
        if (job.kind === "CHALLAN") {
          ins("NEED_INPUT", `NEED_INPUT[OTP]: The portal sent an OTP to the mobile number registered with the vehicle, XXXXXX${last4}.`, { needType: "OTP" });
          this.wait(job, "OTP", T.otp_challan(last4), at);
          break;
        }
        ins("NEED_INPUT", `NEED_INPUT[OTP]: OTP sent to XXXXXX${last4}.`, { needType: "OTP" });
        this.wait(job, "OTP", T.otp(last4), at);
        break;
      case "otp_ok":
        ins("STATUS", `STATUS: OTP accepted. The portal lists ${challansFor(job.topic ?? "").length} pending challans.`);
        // A line for the ticket, so the person sees their code worked while the list is read.
        this.say(job.conversationId, T.challan_reading, job.jobId, [], at);
        break;
      case "shot_challan_form":
        this.shot(job, "challan_form", at);
        break;
      case "shot_challan_list":
        this.shot(job, "challan_list", at);
        break;
      case "logged_in":
        ins("STATUS", "STATUS: Logged in. Opening 'Register complaint'.");
        break;
      case "fill":
        running();
        ins("STATUS", `STATUS: Filling the ${page} form.`);
        this.stage(job, "filling", at);
        break;
      case "ask_captcha":
        // As in the real engine when the question arrives before its picture: the job
        // waits at once, and the prompt is shown when the picture comes in.
        ins("NEED_INPUT", "NEED_INPUT[CAPTCHA]: The form shows a captcha I can't read. Sending a picture of it.", { needType: "CAPTCHA" });
        this.setJob(job, { status: "WAITING_USER", pending: { type: "CAPTCHA", askedAt: new Date(at).toISOString() } }, at);
        this.schedule(job.jobId, at, [[1.5, "captcha_image"]]);
        break;
      case "captcha_image":
        // Shows the prompt with the picture attached and restarts the wait (a new askedAt).
        if (job.status === "WAITING_USER" && job.pending?.type === "CAPTCHA") this.wait(job, "CAPTCHA", T.captcha, at, [this.shot(job, "captcha", at)]);
        break;
      case "confirm": {
        ins("NEED_INPUT", "NEED_INPUT[CONFIRM_SUBMIT]: Name: {{full_name}} | Mobile: {{mobile}} | Consumer no: {{consumer_number}} | Complaint: (as given)", { needType: "CONFIRM_SUBMIT" });
        this.stage(job, "submitting", at);
        this.log(job.jobId, "router", "SUPERVISOR", "Every field in the summary matches the plan and the profile.", { action: "reply_to_agent", verified: false }, at + 400);
        this.log(job.jobId, "router", "REPLY_TO_AGENT", "confirm", {}, at + 450);
        job.counters.routerExchanges += 1;
        break;
      }
      case "ask_consent":
        ins("NEED_INPUT", "NEED_INPUT[CONSENT]: The site asks to accept: I declare that the information given is true to the best of my knowledge.", { needType: "CONSENT" });
        this.wait(job, "CONSENT", T.consent("I declare that the information given is true to the best of my knowledge."), at);
        break;
      case "submit":
        ins("STATUS", job.kind === "COMPLAINT_CAPTCHA" ? "STATUS: Captcha accepted. Submitting the application." : "STATUS: Consent ticked. Submitting the form.");
        this.stage(job, "submitting", at);
        break;
      case "shot_payment":
        this.shot(job, "payment", at);
        break;
      case "pay_ready": {
        // The engine's code ends the job here, without the supervisor: the payment is the person's to make.
        const noLink = job.topic === PAY_NO_LINK;
        const details = noLink ? { ref: job.ref } : { amount: PAY_AMOUNT, link: PAY_LINK, ref: job.ref };
        ins("PAYMENT_READY", noLink ? `PAYMENT_READY: Reached the payment page. Reference: ${job.ref}` : `PAYMENT_READY: Amount due Rs ${PAY_AMOUNT}. Pay at ${PAY_LINK} Reference: ${job.ref}`);
        this.log(job.jobId, "system", "PAYMENT_HANDOFF", "Payment handed over to the user", { ...details, sensitive: true }, at);
        const text = noLink ? `${T.payment_no_details} Reference: ${job.ref}.` : T.payment(PAY_AMOUNT, PAY_LINK, job.ref);
        this.end(job, "DONE", text, at, { result: { paymentHandoff: true, ...details } }, false);
        break;
      }
      case "shot_form":
        this.shot(job, "form", at);
        break;
      case "shot_conf":
        this.shot(job, "confirmation", at);
        break;
      case "shot_result":
        this.shot(job, "result", at);
        break;
      case "done": {
        const isLookup = job.kind === "INFO" || job.kind === "STATUS_CHECK";
        const found = challansFor(job.topic ?? "");
        const result =
          job.kind === "CHALLAN"
            ? { result: `${found.length} pending challans, total due ${rupees(found.reduce((n, c) => n + c.amount, 0))}`, reference_id: "", page_url: CHALLAN_LINK, notes: "Nothing was paid." }
            : isLookup
              ? job.kind === "INFO"
                ? { result: "Electricity complaints helpline: 1912 (toll-free, 24x7)", reference_id: "", page_url: "https://example.gov.in/contact", notes: "" }
                : { result: "Complaint status: In progress, assigned to section engineer", reference_id: job.ref, page_url: "https://example.gov.in/status", notes: "" }
              : job.kind === "COMPLAINT_CAPTCHA"
                ? { result: "Application submitted", reference_id: job.ref, page_url: "https://example.gov.in/certificate", notes: "Status: Under process" }
                : { result: "Complaint registered", reference_id: job.ref, page_url: "https://example.gov.in/complaint", notes: "Status: Submitted" };
        ins("DONE", `DONE: ${JSON.stringify({ ...result, screenshots: job.shots.map((s) => s.split("/").pop()) })}`, { done: result });
        this.setJob(job, { status: "VERIFYING", result }, at);
        break;
      }
      case "final": {
        const challan = job.kind === "CHALLAN";
        const why = challan ? "Result answers the goal, every challan is listed with its amount, screenshots received. Nothing was paid." : "Result answers the goal, reference present, confirmation screenshot received.";
        this.log(job.jobId, "router", "SUPERVISOR", why, { action: "final_to_user", verified: true }, at - 300);
        const text = challan
          ? finalChallan(job.topic ?? "", job.tongue)
          : job.kind === "INFO"
            ? T.final_info
            : job.kind === "STATUS_CHECK"
              ? T.final_status(job.ref)
              : job.kind === "COMPLAINT_CAPTCHA"
                ? T.final_application(job.ref, job.topic || "certificate")
                : T.final_complaint(job.ref, job.freeText);
        this.end(job, "DONE", text, at);
        break;
      }
      case "declined":
        ins("FAILED", "FAILED: USER_DECLINED The user did not agree, nothing was submitted.", { code: "USER_DECLINED", knownCode: true });
        break;
      case "final_declined":
        this.log(job.jobId, "router", "SUPERVISOR", "User declined consent; explain that nothing was submitted.", { action: "final_to_user", verified: false }, at - 300);
        this.end(job, "FAILED", T.declined, at, { failure: { code: "USER_DECLINED", reason: "The user did not agree." } });
        break;
    }
  }

  // ---------------------------------------------------------------- screenshots

  private shotUrl(key: string): string {
    const [, jobId = "", file = ""] = key.split("/");
    const job = this.db.jobs[jobId];
    const profile = job ? (this.db.users[this.db.convs[job.conversationId]?.userId ?? ""] ?? {}) : {};
    const kind = file.replace(".svg", "") as Shot;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(screenshotSvg(kind, job, profile))}`;
  }
}

// ------------------------------------------------------------------ script text

const EN = {
  holding: "Still working on it, I'll update you shortly.",
  started: "On it, opening the website now.",
  logging_in: "Logging in to your account...",
  filling: "Filling in your details...",
  submitting: "Submitting it now...",
  out_of_scope: "I can only help with government websites and services, like complaints, applications or status checks. What do you need from a government office?",
  clarify_what: "Tell me a little more: what's the problem, and which service is it about (electricity, water, a certificate…)?",
  clarify_place: "Which city and state is this in? The office that handles it depends on that.",
  clarify_ref: "What's your complaint or application number? It's on the message or receipt you got when you filed it.",
  clarify_vehicle: "What's the vehicle number? It's on the number plate, for example HR26AB1234.",
  otp: (l4: string) => `The website just sent an OTP to your number ending ${l4}. Can you share it? It expires in a few minutes.`,
  otp_challan: (l4: string) => `The e-Challan portal sent an OTP to the mobile number registered with this vehicle, ending ${l4}. Can you share it?`,
  consent: (t: string) => `Before submitting, the website asks you to agree to this: "${t}". Okay to go ahead?`,
  captcha: "The website wants you to type the text in this image. What does it say?",
  payment: (amount: string, link: string, ref: string) => `Everything's filled in. The last step is paying Rs ${amount}; you can do that here: ${link}. Reference: ${ref}.`,
  payment_no_details: "Everything's filled in. The last step is the payment, which you'll need to do on the website yourself.",
  final_complaint: (ref: string, txt: string) =>
    `I've filed your complaint. Your complaint number is ${ref}, and the office usually replies within 7 working days.\n\nWhat went out in your name: "${txt}"\n\nScreenshots are attached for your records.`,
  final_application: (ref: string, what: string) =>
    `I've submitted your ${what} application. Your application number is ${ref}, and the office usually takes about 15 working days.\n\nScreenshots are attached for your records.`,
  final_info: "The electricity complaints helpline is 1912. It's toll-free and open 24x7. Screenshot of the official page attached for your records.",
  final_status: (ref: string) => `Your complaint ${ref} is in progress: it's been assigned to the section engineer. Screenshot attached for your records.`,
  challan_reading: "OTP accepted. Reading the challans on your vehicle now.",
  final_challan: (vehicle: string, lines: string, total: string, link: string, n: number) =>
    `I found ${n} pending challans on ${vehicle}.\n\n${lines}\n\nTotal due: ${total}\n\nI have not paid anything. You can pay on the official site: ${link}`,
  declined: "Okay, I've stopped. Nothing was submitted. Message me if you change your mind.",
};

const HL: typeof EN = {
  holding: "Abhi kaam chal raha hai, thodi der mein batata hoon.",
  started: "Kaam shuru, website khol rahe hain.",
  logging_in: "Aapke account mein login kar rahe hain...",
  filling: "Aapki details bhar rahe hain...",
  submitting: "Ab submit kar rahe hain...",
  out_of_scope: "Main sirf sarkari websites aur services mein madad kar sakta hoon, jaise complaint, application ya status check. Batao, kis sarkari kaam mein madad chahiye?",
  clarify_what: "Thoda aur batao: problem kya hai, aur kis service ki baat hai (bijli, paani, certificate…)?",
  clarify_place: "Ye kis shehar aur state mein hai? Usi se pata chalega kaunsa office dekhega.",
  clarify_ref: "Aapka complaint ya application number kya hai? Complaint karte waqt jo message ya receipt mila tha, usme hoga.",
  clarify_vehicle: "Gaadi ka number kya hai? Number plate pe likha hota hai, jaise HR26AB1234.",
  otp: (l4: string) => `Website ne aapke number ${l4} pe OTP bheja hai. Bata doge? Kuch minute mein expire ho jayega.`,
  otp_challan: (l4: string) => `e-Challan portal ne is gaadi ke registered mobile number pe OTP bheja hai, jiske aakhri ank ${l4} hain. Bata doge?`,
  consent: (t: string) => `Submit se pehle website ye maan'ne ko bol rahi hai: "${t}". Aage badhein?`,
  captcha: "Website ek captcha maang rahi hai. Is image mein kya likha hai?",
  payment: (amount: string, link: string, ref: string) => `Sab bhar diya hai. Bas Rs ${amount} ka payment baaki hai, yahan se kar sakte ho: ${link}. Reference: ${ref}.`,
  payment_no_details: "Sab bhar diya hai. Bas payment baaki hai, woh aapko website pe khud karna hoga.",
  final_complaint: (ref: string, txt: string) =>
    `Complaint ho gayi. Aapka complaint number ${ref} hai, office aam taur pe 7 working days mein jawab deta hai.\n\nAapke naam se ye gaya: "${txt}"\n\nScreenshots aapke records ke liye bheje hain.`,
  final_application: (ref: string, what: string) =>
    `Aapka ${what} ka application submit ho gaya. Application number ${ref} hai, office aam taur pe 15 working days leta hai.\n\nScreenshots aapke records ke liye bheje hain.`,
  final_info: "Bijli complaint ka helpline number 1912 hai. Toll-free hai aur 24x7 chalta hai. Official page ka screenshot records ke liye bheja hai.",
  final_status: (ref: string) => `Aapki complaint ${ref} pe kaam chal raha hai, section engineer ko di gayi hai. Screenshot records ke liye bheja hai.`,
  challan_reading: "OTP sahi hai. Ab aapki gaadi ke challan dekh rahe hain.",
  final_challan: (vehicle: string, lines: string, total: string, link: string, n: number) =>
    `${vehicle} pe ${n} pending challan mile.\n\n${lines}\n\nKul baaki: ${total}\n\nMaine koi payment nahi kiya hai. Official site pe pay kar sakte ho: ${link}`,
  declined: "Theek hai, ruk gaya. Kuch submit nahi hua. Mann badle toh message kar dena.",
};

/** The closing message of a challan lookup: one challan per line, the total, and where to pay. */
function finalChallan(vehicle: string, tongue: Tongue): string {
  const hl = tongue === "hinglish";
  const list = challansFor(vehicle);
  const lines = list.map((c, i) => `${i + 1}. Challan ${c.no} (${c.date}): ${hl ? c.offenceHl : c.offence}, ${c.place}. ${rupees(c.amount)}`).join("\n");
  const total = rupees(list.reduce((n, c) => n + c.amount, 0));
  return (hl ? HL : EN).final_challan(vehicle, lines, total, CHALLAN_LINK, list.length);
}

function detectTongue(text: string): Tongue {
  if (/[ऀ-ॿ]/.test(text)) return "hinglish";
  return /\b(mera|meri|mere|hai|nahi|kya|kaise|batao|bijli|paani|aa raha|ho gaya|karo|kab|kyun|chahiye)\b/i.test(text) ? "hinglish" : "en";
}

function classify(lower: string): Kind | null {
  // Looking up challans or traffic fines comes first: it is neither a payment nor a complaint status. Paying one is still a payment.
  if (/(challan|chalan|traffic fine|traffic ticket|चालान)/.test(lower) && !/\b(pay|paying|payment)\b|bhugtan|bharna|bharni|भुगतान|भरना|भरनी/.test(lower)) return "CHALLAN";
  if (/(helpline|customer care|toll.?free|contact|phone number|number for|helpdesk|कस्टमर केयर|हेल्पलाइन)/.test(lower)) return "INFO";
  if (/(status|track|kya hua|update on|स्थिति|स्टेटस)/.test(lower)) return "STATUS_CHECK";
  // Paying comes before the bill rule: "pay my electricity bill" is a payment, not a complaint.
  if (/\b(pay|paying|payment|challan|tax)\b|bhugtan|भुगतान/.test(lower)) return "PAYMENT";
  if (/(certificate|birth|income|praman|प्रमाण)/.test(lower)) return "COMPLAINT_CAPTCHA";
  if (/(streetlight|street light|स्ट्रीट)/.test(lower)) return "COMPLAINT_CONSENT";
  if (/(bill|bijli|electric|power|meter|light|current|बिजली)/.test(lower)) return "COMPLAINT_OTP";
  if (/(water|paani|pani|supply|garbage|kachra|road|pothole|drain|sewage|complain|complaint|पानी|कचरा|सड़क|शिकायत)/.test(lower)) return "COMPLAINT_CONSENT";
  return null;
}

function mentionsPlace(lower: string): boolean {
  return /(delhi|mumbai|pune|hyderabad|bengaluru|bangalore|chennai|kolkata|jaipur|lucknow|patna|bhopal|indore|ahmedabad|surat|nagpur|noida|gurgaon|gurugram|chandigarh|kochi|telangana|maharashtra|karnataka|tamil|kerala|bihar|uttar|madhya|rajasthan|gujarat|punjab|haryana|bengal|odisha|assam|state|city|district)/.test(
    lower,
  );
}

function isYes(text: string): boolean {
  if (/\b(no|not|nahi|nahin|stop|don'?t|mat|cancel|wait)\b|नहीं|❌/i.test(text)) return false;
  return /\b(yes|ok|okay|haan|han|ji|sure|go ahead|agree|proceed|theek|continue)\b|हाँ|हां|👍/i.test(text);
}

function makePlan(kind: Kind, text: string, profile: Profile): JobPlan {
  const region = { state: profile.state ?? "", district: profile.district ?? "", city: profile.city ?? "" };
  const water = /water|paani|pani|supply/i.test(text);
  switch (kind) {
    case "COMPLAINT_OTP":
      return {
        task_type: "COMPLAINT",
        goal: "File a complaint about a wrong electricity bill",
        authority: `${region.state || "State"} electricity distribution company`,
        region,
        site_id: null,
        start_url: null,
        flow: ["LOGIN_OTP", "NAVIGATE", "FILL", "VERIFY", "SUBMIT", "RETRIEVE"],
        fields_needed: ["full_name", "mobile", "consumer_number"],
        expected_output: "complaint number and status",
      };
    case "COMPLAINT_CONSENT":
      return {
        task_type: "COMPLAINT",
        goal: water ? "Report no water supply in the area" : "Register a civic complaint",
        authority: water ? `${region.city || "City"} water supply board` : `${region.city || "City"} municipal corporation`,
        region,
        site_id: null,
        start_url: null,
        flow: ["NAVIGATE", "FILL", "VERIFY", "SUBMIT", "RETRIEVE"],
        fields_needed: ["full_name", "mobile", "address"],
        expected_output: "complaint number and status",
      };
    case "COMPLAINT_CAPTCHA": {
      const cert = topicFor(kind, text);
      return {
        task_type: "APPLICATION",
        goal: `Apply for ${/^[aeiou]/.test(cert) ? "an" : "a"} ${cert}`,
        authority: `${region.state || "State"} e-District services`,
        region,
        site_id: null,
        start_url: null,
        flow: ["NAVIGATE", "FILL", "VERIFY", "SUBMIT", "RETRIEVE"],
        fields_needed: ["full_name", "mobile"],
        expected_output: "application number and status",
      };
    }
    case "PAYMENT": {
      const topic = topicFor(kind, text);
      return {
        task_type: "APPLICATION",
        goal: `Pay the ${topic.toLowerCase()}`,
        authority: topic.startsWith("Traffic")
          ? `${region.state || "State"} traffic police`
          : topic === "Water bill"
            ? `${region.city || "City"} water supply board`
            : topic === "Electricity bill"
              ? `${region.state || "State"} electricity distribution company`
              : topic === "Property tax"
                ? `${region.city || "City"} municipal corporation`
                : `${region.state || "State"} online payments portal`,
        region,
        site_id: null,
        start_url: null,
        flow: ["NAVIGATE", "FILL", "VERIFY", "PAY_HANDOFF"],
        fields_needed: ["full_name", "mobile"],
        expected_output: "payment page with the amount due",
      };
    }
    case "CHALLAN": {
      const vehicle = vehicleIn(text);
      const state = VEHICLE_STATES[vehicle.slice(0, 2)] ?? "";
      return {
        task_type: "STATUS_CHECK",
        goal: `Check pending traffic challans on ${vehicle || "the vehicle"}`,
        authority: state ? `e-Challan, Parivahan (${state})` : "e-Challan, Parivahan",
        region: state && state !== region.state ? { state, district: "", city: "" } : region,
        site_id: null,
        start_url: CHALLAN_LINK,
        flow: ["NAVIGATE", "FILL", "SEARCH", "RETRIEVE"],
        fields_needed: [],
        expected_output: "pending challans with their amounts, and where to pay",
      };
    }
    case "INFO":
      return {
        task_type: "INFO",
        goal: "Find the official helpline number for electricity complaints",
        authority: "State electricity distribution company",
        region,
        site_id: null,
        start_url: null,
        flow: ["NAVIGATE", "SEARCH", "RETRIEVE"],
        fields_needed: [],
        expected_output: "helpline number",
      };
    case "STATUS_CHECK":
      return {
        task_type: "STATUS_CHECK",
        goal: "Check the status of an existing complaint",
        authority: `${region.state || "State"} grievance portal`,
        region,
        site_id: null,
        start_url: null,
        flow: ["NAVIGATE", "SEARCH", "RETRIEVE"],
        fields_needed: ["mobile"],
        expected_output: "current status",
      };
  }
}

function freeTextFor(kind: Kind, text: string): string {
  if (kind === "COMPLAINT_OTP") return "My latest electricity bill is higher than my usual usage and appears to be incorrect. Please check the meter reading and correct the bill.";
  if (kind === "COMPLAINT_CONSENT") return /water|paani|pani/i.test(text) ? "There has been no water supply in my area for the last few days. Please restore the supply." : text.slice(0, 300);
  if (kind === "CHALLAN") return `Vehicle number: ${vehicleIn(text)}`;
  return "";
}

/** Which certificate is applied for, what is being paid, or the vehicle whose challans are looked up; empty for the other kinds. */
function topicFor(kind: Kind, text: string): string {
  const lower = text.toLowerCase();
  if (kind === "COMPLAINT_CAPTCHA") return /birth|janm|जन्म/.test(lower) ? "birth certificate" : /income|आय प्रमाण/.test(lower) ? "income certificate" : "certificate";
  if (kind === "CHALLAN") return vehicleIn(text);
  if (kind !== "PAYMENT") return "";
  if (/\bfine\b|jurmana|जुर्माना/.test(lower)) return PAY_NO_LINK;
  if (/challan|चालान/.test(lower)) return "Traffic challan";
  if (/water|paani|pani|पानी/.test(lower)) return "Water bill";
  if (/bill|bijli|electric|बिजली|बिल/.test(lower)) return "Electricity bill";
  if (/property|house|ghar|संपत्ति/.test(lower)) return "Property tax";
  return "Government fee";
}

function taskTemplate(jobId: string, plan: JobPlan, free: string): string {
  return [
    `[JOB ${jobId}] Government website task for a citizen.`,
    `GOAL: ${plan.goal}`,
    `SITE: Find the official site for: ${plan.authority} | ${[plan.region.city, plan.region.state].filter(Boolean).join(", ") || "India"}`,
    `FLOW: ${plan.flow.join(" → ")}`,
    `DETAILS: ${plan.fields_needed.map((f) => `${f}: {{${f}}}`).join(", ") || "none"}`,
    `TEXT TO USE: ${free || "none"}`,
    `RETURN: ${plan.expected_output}`,
  ].join("\n");
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** The captcha picture: six characters behind a few scratches, clearly labelled as a demo. Any answer is accepted. */
function captchaSvg(seed: string): string {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const next = () => {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    return h / 4294967296;
  };
  const between = (a: number, b: number) => Math.round(a + next() * (b - a));
  const inks = ["#1f3a6d", "#7a2e2e", "#2f5d3a", "#4a3a7a"];
  const specks = Array.from({ length: 36 }, () => `<circle cx="${between(66, 534)}" cy="${between(70, 186)}" r="2" fill="#5b6272" opacity=".4"/>`).join("");
  const scratches = Array.from(
    { length: 5 },
    () =>
      `<path d="M${between(64, 200)} ${between(76, 182)} Q ${between(220, 380)} ${between(62, 196)} ${between(400, 536)} ${between(76, 182)}" stroke="${inks[between(0, 3)]}" stroke-width="2" fill="none" opacity=".45"/>`,
  ).join("");
  const letters = Array.from({ length: 6 }, (_, i) => {
    const x = 112 + i * 75;
    const y = between(140, 158);
    return `<text x="${x}" y="${y}" font-size="60" font-weight="700" font-family="Georgia, 'Times New Roman', serif" text-anchor="middle" fill="${inks[between(0, 3)]}" transform="rotate(${between(-16, 16)} ${x} ${y - 20})">${ALPHA[Math.floor(next() * ALPHA.length)]}</text>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="260" viewBox="0 0 600 260" font-family="Arial, sans-serif">
    <rect width="600" height="260" fill="#f3f5f9"/>
    <text x="60" y="45" font-size="16" font-weight="700" fill="#1d2433">Enter the characters shown below</text>
    ${REC ? "" : `<rect x="484" y="28" width="56" height="24" rx="4" fill="#f29b30"/><text x="512" y="45" font-size="13" font-weight="700" fill="#fff" text-anchor="middle">DEMO</text>`}
    <rect x="60" y="62" width="480" height="132" rx="6" fill="#e6ecf6" stroke="#c9d1de"/>
    ${specks}${scratches}${letters}
    ${REC ? "" : `<text x="300" y="228" font-size="13" fill="#5b6272" text-anchor="middle">Simulated captcha · not a real government website · any answer is accepted</text>`}
  </svg>`;
}

/** The watermark and small print on every demo page. Left off while recording (?rec=1). */
const DEMO_MARK = REC
  ? ""
  : `<text x="400" y="380" font-size="120" fill="#f29b30" opacity=".12" text-anchor="middle" font-weight="700" transform="rotate(-18 400 380)">DEMO</text>
    <text x="770" y="590" font-size="11" fill="#8a93a3" text-anchor="end">Simulated screenshot · not a real government website</text>`;

function screenshotSvg(kind: Shot, job: StoredJob | undefined, profile: Profile): string {
  if (kind === "captcha") return captchaSvg(job?.jobId ?? "demo");
  if (kind === "challan_form" || kind === "challan_list") return challanSvg(kind, job);
  const cert = job?.kind === "COMPLAINT_CAPTCHA";
  const topic = job?.topic ?? "";
  const name = profile.full_name ?? "Test User";
  const mobile = (profile.mobile ?? "9000004821").replace(/\d(?=\d{4})/g, "X");
  const ref = job?.ref ?? "SIM-00000";
  const authority = esc(job?.plan.authority ?? "Government portal");
  const date = new Date(job?.updatedAt ?? Date.now()).toLocaleDateString("en-IN");
  const row = (y: number, k: string, v: string) =>
    `<text x="60" y="${y}" font-size="15" fill="#5b6272">${esc(k)}</text><rect x="260" y="${y - 20}" width="480" height="30" rx="4" fill="#fff" stroke="#c9d1de"/><text x="272" y="${y}" font-size="15" fill="#1d2433">${esc(v)}</text>`;
  let body = "";
  if (kind === "payment") {
    body = `<text x="60" y="190" font-size="22" font-weight="700" fill="#1d2433">Payment summary</text>
      ${row(240, "Name", name)}
      ${row(285, "Paying for", topic || "Government fee")}
      ${row(330, "Reference number", ref)}
      ${topic === PAY_NO_LINK ? "" : row(375, "Amount due", `Rs ${PAY_AMOUNT}.00`)}
      <text x="60" y="435" font-size="15" font-weight="700" fill="#b3541e">Not paid yet. You make the payment yourself on this page.</text>
      <rect x="560" y="500" width="180" height="40" rx="6" fill="#1f4e9c"/><text x="650" y="526" font-size="16" fill="#fff" text-anchor="middle">Proceed to pay</text>`;
  } else if (kind === "form" && cert) {
    body = `<text x="60" y="190" font-size="22" font-weight="700" fill="#1d2433">Apply for a certificate</text>
      ${row(240, "Applicant name", name)}
      ${row(285, "Mobile", mobile)}
      ${row(330, "Certificate", (topic || "certificate").replace(/^./, (c) => c.toUpperCase()))}
      ${row(375, "Purpose", "Personal records")}
      <rect x="590" y="500" width="150" height="40" rx="6" fill="#1f4e9c"/><text x="665" y="526" font-size="16" fill="#fff" text-anchor="middle">Submit</text>`;
  } else if (kind === "confirmation" && cert) {
    body = `<circle cx="400" cy="215" r="34" fill="#e3f4ea"/><path d="M384 216l11 11 22-24" stroke="#1f8a5b" stroke-width="6" fill="none" stroke-linecap="round"/>
      <text x="400" y="290" font-size="24" font-weight="700" fill="#1d2433" text-anchor="middle">Application submitted successfully</text>
      ${row(345, "Application number", ref)}
      ${row(390, "Date", date)}
      ${row(435, "Status", "Under process")}
      ${row(480, "Usually issued in", "15 working days")}`;
  } else if (kind === "form") {
    body = `<text x="60" y="190" font-size="22" font-weight="700" fill="#1d2433">Register complaint</text>
      ${row(240, "Consumer name", name)}
      ${row(285, "Mobile", mobile)}
      ${row(330, "Consumer number", profile.consumer_number ?? "0000123456")}
      ${row(375, "Category", job?.kind === "COMPLAINT_OTP" ? "Billing – excess bill" : "Water supply – no supply")}
      <text x="60" y="425" font-size="15" fill="#5b6272">Description</text>
      <rect x="260" y="405" width="480" height="70" rx="4" fill="#fff" stroke="#c9d1de"/>
      <text x="272" y="430" font-size="13" fill="#1d2433">${esc((job?.freeText ?? "").slice(0, 62))}</text>
      <text x="272" y="450" font-size="13" fill="#1d2433">${esc((job?.freeText ?? "").slice(62, 124))}</text>
      <rect x="590" y="500" width="150" height="40" rx="6" fill="#1f4e9c"/><text x="665" y="526" font-size="16" fill="#fff" text-anchor="middle">Submit</text>`;
  } else if (kind === "confirmation") {
    body = `<circle cx="400" cy="215" r="34" fill="#e3f4ea"/><path d="M384 216l11 11 22-24" stroke="#1f8a5b" stroke-width="6" fill="none" stroke-linecap="round"/>
      <text x="400" y="290" font-size="24" font-weight="700" fill="#1d2433" text-anchor="middle">Complaint registered successfully</text>
      ${row(345, "Reference number", ref)}
      ${row(390, "Date", date)}
      ${row(435, "Status", "Submitted")}
      ${row(480, "Expected resolution", "7 working days")}`;
  } else {
    body =
      job?.kind === "STATUS_CHECK"
        ? `<text x="60" y="190" font-size="22" font-weight="700" fill="#1d2433">Track complaint</text>${row(240, "Reference number", ref)}${row(285, "Status", "In progress")}${row(330, "Assigned to", "Section engineer")}${row(375, "Last updated", date)}`
        : `<text x="60" y="190" font-size="22" font-weight="700" fill="#1d2433">Contact us</text>${row(240, "Electricity complaints", "1912 (toll-free, 24x7)")}${row(285, "Email", "complaints@example.gov.in")}${row(330, "Office hours", "10:00 – 17:30, Mon–Sat")}`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600" font-family="Arial, sans-serif">
    <rect width="800" height="600" fill="#f3f5f9"/>
    <rect width="800" height="70" fill="#1f3a6d"/><rect y="70" width="800" height="6" fill="#f29b30"/>
    <circle cx="44" cy="35" r="20" fill="#fff" opacity=".9"/><text x="44" y="41" font-size="16" text-anchor="middle" fill="#1f3a6d" font-weight="700">⚙</text>
    <text x="78" y="32" font-size="18" fill="#fff" font-weight="700">${authority}</text>
    <text x="78" y="54" font-size="12" fill="#c9d6ef">Consumer services portal · example.gov.in</text>
    <rect x="30" y="110" width="740" height="460" rx="8" fill="#fff" stroke="#dde3ec"/>
    <rect x="30" y="110" width="740" height="40" rx="8" fill="#eef2f8"/><text x="50" y="136" font-size="13" fill="#5b6272">Home › Consumer services › ${kind === "result" ? "Information" : kind === "payment" ? "Payments" : cert ? "Certificates" : "Complaints"}</text>
    ${body}
    ${DEMO_MARK}
  </svg>`;
}

/**
 * The two pages of the challan lookup: the search form with the vehicle number
 * filled in, and the list of pending challans with the total. A plain portal
 * layout of our own, not a copy of any real website.
 */
function challanSvg(kind: "challan_form" | "challan_list", job: StoredJob | undefined): string {
  const vehicle = job?.topic || "HR26AB1234";
  const state = VEHICLE_STATES[vehicle.slice(0, 2)] ?? "";
  const list = challansFor(vehicle);
  const total = list.reduce((n, c) => n + c.amount, 0);
  const menu: [number, string][] = [
    [452, "Home"],
    [610, "Check challan status"],
    [700, "Pay online"],
    [760, "Help"],
  ];
  const here = kind === "challan_form" ? "Check challan status" : "Check challan status › Challan details";
  let body = "";
  if (kind === "challan_form") {
    const radio = (x: number, label: string, on: boolean) =>
      `<circle cx="${x}" cy="236" r="8" fill="#fff" stroke="${on ? "#1f4e9c" : "#9aa3b2"}" stroke-width="2"/>${on ? `<circle cx="${x}" cy="236" r="4" fill="#1f4e9c"/>` : ""}<text x="${x + 16}" y="241" font-size="15" fill="#1d2433">${label}</text>`;
    body = `<text x="60" y="190" font-size="22" font-weight="700" fill="#1d2433">Check challan status</text>
      <text x="60" y="241" font-size="15" fill="#5b6272">Search by</text>
      ${radio(270, "Vehicle number", true)}${radio(430, "Challan number", false)}${radio(590, "DL number", false)}
      <text x="60" y="301" font-size="15" fill="#5b6272">Vehicle number</text>
      <rect x="260" y="278" width="480" height="36" rx="4" fill="#fff" stroke="#1f4e9c" stroke-width="2"/>
      <text x="274" y="302" font-size="18" font-weight="700" letter-spacing="1.5" fill="#1d2433">${esc(vehicle)}</text>
      <text x="60" y="355" font-size="15" fill="#5b6272">State</text>
      <rect x="260" y="333" width="480" height="32" rx="4" fill="#f3f5f9" stroke="#c9d1de"/>
      <text x="274" y="354" font-size="15" fill="#1d2433">${esc(state || "Taken from the vehicle number")}</text>
      <rect x="260" y="388" width="480" height="56" rx="6" fill="#eef4ff" stroke="#c9d8f2"/>
      <text x="276" y="412" font-size="13" fill="#1f3a6d">An OTP will be sent to the mobile number registered with this</text>
      <text x="276" y="431" font-size="13" fill="#1f3a6d">vehicle before the challan details are shown.</text>
      <rect x="590" y="500" width="150" height="40" rx="6" fill="#1f4e9c"/><text x="665" y="526" font-size="16" fill="#fff" text-anchor="middle">Get details</text>`;
  } else {
    const rows = list
      .map((c, i) => {
        const y = 286 + i * 62;
        return `<rect x="50" y="${y}" width="700" height="62" fill="${i % 2 ? "#fafbfd" : "#fff"}" stroke="#dde3ec"/>
      <text x="62" y="${y + 36}" font-size="13" font-weight="700" fill="#1d2433">${esc(c.no)}</text>
      <text x="212" y="${y + 36}" font-size="13" fill="#1d2433">${esc(c.date)}</text>
      <text x="316" y="${y + 27}" font-size="13" fill="#1d2433">${esc(c.offence)}</text>
      <text x="316" y="${y + 46}" font-size="12" fill="#5b6272">${esc(c.place)}</text>
      <text x="640" y="${y + 36}" font-size="14" font-weight="700" fill="#1d2433" text-anchor="end">${rupees(c.amount)}</text>
      <rect x="662" y="${y + 20}" width="74" height="24" rx="12" fill="#fdecd8"/><text x="699" y="${y + 37}" font-size="12" font-weight="700" fill="#b3541e" text-anchor="middle">Pending</text>`;
      })
      .join("");
    const end = 286 + list.length * 62;
    body = `<text x="60" y="190" font-size="22" font-weight="700" fill="#1d2433">Challan details</text>
      <text x="60" y="222" font-size="15" fill="#5b6272">Vehicle number</text>
      <text x="174" y="222" font-size="15" font-weight="700" letter-spacing="1" fill="#1d2433">${esc(vehicle)}</text>
      <text x="740" y="222" font-size="14" fill="#5b6272" text-anchor="end">${list.length} pending challans</text>
      <rect x="50" y="250" width="700" height="36" fill="#eef2f8" stroke="#dde3ec"/>
      <text x="62" y="273" font-size="12" font-weight="700" fill="#5b6272">CHALLAN NUMBER</text>
      <text x="212" y="273" font-size="12" font-weight="700" fill="#5b6272">DATE</text>
      <text x="316" y="273" font-size="12" font-weight="700" fill="#5b6272">OFFENCE AND PLACE</text>
      <text x="640" y="273" font-size="12" font-weight="700" fill="#5b6272" text-anchor="end">AMOUNT</text>
      <text x="699" y="273" font-size="12" font-weight="700" fill="#5b6272" text-anchor="middle">STATUS</text>
      ${rows}
      <rect x="50" y="${end}" width="700" height="44" fill="#f3f5f9" stroke="#dde3ec"/>
      <text x="316" y="${end + 28}" font-size="15" font-weight="700" fill="#1d2433">Total pending amount</text>
      <text x="640" y="${end + 28}" font-size="16" font-weight="700" fill="#1d2433" text-anchor="end">${rupees(total)}</text>
      <text x="60" y="526" font-size="13" fill="#5b6272">Showing ${list.length} of ${list.length} challans. Payment status: not paid.</text>
      <rect x="590" y="500" width="150" height="40" rx="6" fill="#1f4e9c"/><text x="665" y="526" font-size="16" fill="#fff" text-anchor="middle">Pay now</text>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600" font-family="Arial, sans-serif">
    <rect width="800" height="600" fill="#f3f5f9"/>
    <rect width="800" height="70" fill="#1f3a6d"/><rect y="70" width="800" height="6" fill="#f29b30"/>
    <text x="40" y="36" font-size="24" fill="#fff" font-weight="700">e-Challan</text>
    <text x="40" y="56" font-size="12" fill="#c9d6ef">Traffic challan services${state ? ` · ${esc(state)}` : ""}</text>
    ${menu.map(([x, label], i) => `<text x="${x}" y="42" font-size="13" fill="${i === 1 ? "#fff" : "#c9d6ef"}" font-weight="${i === 1 ? 700 : 400}" text-anchor="end">${label}</text>`).join("")}
    <rect x="30" y="110" width="740" height="460" rx="8" fill="#fff" stroke="#dde3ec"/>
    <rect x="30" y="110" width="740" height="40" rx="8" fill="#eef2f8"/><text x="50" y="136" font-size="13" fill="#5b6272">Home › ${here}</text>
    ${body}
    ${DEMO_MARK}
  </svg>`;
}
