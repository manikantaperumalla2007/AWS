# API guide for the frontend

Everything a chat UI needs to talk to the deployed backend. You don't need AWS access, the WhatsApp bridge or this codebase running: just the address and the key below.

## Basics

- **Base URL:** `https://exkm5xcvge.execute-api.ap-south-1.amazonaws.com`
- **Auth:** two kinds of caller.
  - **Owner:** header `x-api-key: <key>`. Get the key from the project owner privately (it lives in AWS SSM Parameter Store as `/govagent/api-key`). Never commit it to git or build it into the site. Full access.
  - **Guest (public mode):** no `x-api-key` header at all (or an empty one). Limited: see [Guest mode](#guest-mode-no-key) below.
  - A **wrong** (non-empty, not matching) key is `401 {"error":"unauthorized"}`, never a silent downgrade to guest, so an owner's typo shows. To use the public version, drop the header instead of sending a placeholder.
- **JSON** in and out (`content-type: application/json`).
- **CORS:** open (`*`) for `GET`, `POST`, `PUT` with headers `content-type` and `x-api-key`, so a browser app on any origin can call it, with or without the key.
- **Rate limit:** 30 requests/second (burst 60) for all callers together, owner and guests. Poll every 1.5-2 s, not faster. Over it, API Gateway itself answers `429 {"message":"Too Many Requests"}`: treat every 429 as "try again later", whatever the body.
- **Errors:** `{ "error": "...", "details"?: [{ "path": "...", "message": "..." }] }` with 400 (bad input), 401, 404, 409, 429 (guest limit), 502, 500.

MVP note: the owner key is shared, and a browser app exposes it to anyone who opens dev tools: keep it out of the published site (the public site runs as a guest) and paste it only in your own browser.

## How a chat works

Replies are asynchronous: you post the user's message, then poll for new messages.

```
1. POST /users                         -> userId          (once per person)
2. POST /conversations                 -> conversationId  (once per chat)
3. POST /conversations/{id}/messages   -> 202 accepted    (each time the user sends)
4. GET  /conversations/{id}/messages?after=<cursor>   every 1.5-2 s -> new messages
```

The assistant may send several messages for one user message: a question, progress updates ("Logging in to your account..."), a request for an OTP, and finally the result with screenshots. Keep polling while a job is running. A job can take 1-5 minutes.

When the assistant asks for something (OTP, captcha text, "okay to go ahead?"), the user just answers in the chat with another `POST .../messages`. The backend knows what the answer is for.

## Endpoints

### POST /users -> 201
Creates a person with their saved details (used to fill government forms).

Request:
```json
{ "profile": { "full_name": "Asha Verma", "mobile": "9876543210", "state": "Telangana", "city": "Hyderabad", "consumer_number": "1234567890" } }
```
Response: `{ "userId": "uuid" }`

Rules: field names are letters, digits and `_` (spaces/caps are normalised, e.g. "Consumer Number" -> `consumer_number`); values up to 500 characters. **ID numbers are refused** (Aadhaar, PAN, passport, voter ID, driving licence, by field name or by value shape): `400` with a message. Never ask users to type those; the executor has them in its own vault. `profile` may be empty: `{}`.

Useful fields: `full_name`, `mobile`, `email`, `address`, `state`, `district`, `city`, `pincode`, `consumer_number`. Any other field name is allowed.

### PUT /users/{userId}/profile -> 200
Adds, changes or removes details. `null` or `""` removes a field.
```json
{ "profile": { "city": "Pune", "pincode": null } }
```
Response: `{ "userId": "uuid", "profileFields": ["city", "full_name", ...] }`: field **names** only; values are never returned.

### POST /conversations -> 201
```json
{ "userId": "uuid" }
```
Response: `{ "conversationId": "uuid" }`. 404 if the user doesn't exist.

### POST /conversations/{conversationId}/messages -> 202
```json
{ "text": "my electricity bill is wrong" }
```
Response: `{ "accepted": true, "sk": "2026-11-29T18:58:40.123Z#01J..." }`. Text 1-4000 characters. Returns at once; the reply comes via polling. `502 {"error":"saved but could not start processing"}` means the message was stored but not processed: tell the user to try again in a moment (resending creates a duplicate message).

### GET /conversations/{conversationId}/messages?after=<cursor> -> 200
Response:
```json
{
  "messages": [
    {
      "sk": "2026-11-29T18:59:18.001Z#01J...",
      "role": "assistant",
      "text": "I've filed your complaint. Your complaint number is CMP123.",
      "attachments": [{ "key": "jobs/JW86VR/01J....png", "url": "https://...signed..." }],
      "jobId": "JW86VR",
      "createdAt": "2026-11-29T18:59:18.001Z"
    }
  ],
  "cursor": "2026-11-29T18:59:18.001Z#01J..."
}
```
- Messages come oldest first, up to 100 per call, both `user` and `assistant`.
- Pass the returned `cursor` as `?after=` next time (URL-encode it: it contains `#`). The first call has no `after`. The cursor stays the same when nothing is new.
- `attachments[].url` is a screenshot (PNG/JPG) you can show in an `<img>`; the link **expires after 1 hour**, so fetch the messages again for a fresh link instead of storing it.
- `jobId` on assistant messages tells you which task the message belongs to.

### GET /jobs/{jobId} -> 200
Status of one task, for a progress indicator or a details panel.
```json
{
  "jobId": "JW86VR",
  "conversationId": "uuid",
  "status": "RUNNING",
  "plan": { "task_type": "COMPLAINT", "goal": "File a complaint about a wrong electricity bill", "authority": "...", "region": { "state": "", "district": "", "city": "" }, "site_id": null, "start_url": null, "flow": ["LOGIN_OTP", "FILL", "SUBMIT"], "fields_needed": ["full_name", "mobile"], "expected_output": "complaint number" },
  "pending": { "type": "OTP", "askedAt": "..." },
  "counters": { "routerExchanges": 1, "helpCount": 0, "retryCount": 0 },
  "stagesSent": ["started", "logging_in"],
  "screenshots": [{ "key": "...", "url": "..." }],
  "result": { "reference_id": "CMP123" },
  "failure": null,
  "createdAt": "...", "updatedAt": "..."
}
```
`status`: `QUEUED` (waiting for another task to finish), `SENT`, `RUNNING`, `WAITING_USER` (`pending.type` says what for: `OTP`, `CAPTCHA`, `CONSENT`, `ROUTER_QUESTION`), `VERIFYING`, then one of `DONE`, `FAILED` (`failure.code`/`reason`), `ABORTED`.

UI ideas: show a progress bar from `stagesSent` (`started` -> `logging_in` -> `filling` -> `submitting`), an "OTP needed" badge when `pending.type` is `OTP`, and stop polling quickly once the status is DONE/FAILED/ABORTED and the final message has arrived.

### GET /jobs/{jobId}/events?after=<cursor> -> 200
The full behind-the-scenes log of a task, for a "how it works" demo screen.
```json
{ "jobId": "JW86VR", "events": [{ "sk": "...", "at": "...", "from": "instinct", "kind": "STATUS", "text": "STATUS: Logging in...", "meta": {} }], "cursor": "..." }
```
`from` is `router` (the AI), `instinct` (the browsing agent), `user` or `system`. OTPs and captcha answers show as `[hidden]` and personal details as `{{field}}`, so this log is safe to show on screen. Paging works like the messages cursor (up to 500 per call).

## Guest mode (no key)

The hosted app talks to the API **without** a key, as a guest. Guests can run real tasks with their own details (challan checks, complaints, status checks, OTP to their own phone, captchas, confirming a submit), but never anything needing an ID number from the vault, a password login or an upload. Spec: [GUEST-MODE.md](GUEST-MODE.md).

**What a guest may use.** Guests only see records created in guest mode. Anything else answers exactly like an unknown id, so nothing is revealed:

| Request (no key) | Rule | Otherwise |
|---|---|---|
| `POST /users` | Creates a guest user. Rate limited. | `429` |
| `PUT /users/{userId}/profile` | Only a guest user. | `404 {"error":"user not found"}` |
| `POST /conversations` | Only with a guest user's `userId`. Creates a guest conversation. Rate limited. | `404 {"error":"user not found"}`, `429` |
| `POST /conversations/{id}/messages` | Only a guest conversation. Rate limited. | `404 {"error":"conversation not found"}`, `429` |
| `GET /conversations/{id}/messages` | Only a guest conversation. | `404 {"error":"conversation not found"}` |
| `GET /jobs/{jobId}?conversationId=<id>`, `GET /jobs/{jobId}/events?conversationId=<id>&after=...` | Only a guest job, and only with its own conversation's id (job ids are short and guessable; conversation ids are not). Without it, with another id, or for owner jobs, `UNASSIGNED`, `DEDUP`, `QUOTA` and unknown ids: all the same. | `404 {"error":"job not found"}` |

So a guest app must create its own user and conversation (keep their ids in the browser); ids made with the owner key don't work without it. A connection check can still call `GET /jobs/PING00` with no key: `404 {"error":"job not found"}` means the API is up. With the key, the owner can read and use everything, guest records included.

**Limits** (per UTC day, counted per caller IP as API Gateway sees it, IPv6 per /64, and for all guests together):

| What | Per IP | All guests |
|---|---|---|
| New users | 10 | 300 |
| New conversations | 20 | 500 |
| Messages | 40 | 600 |
| Tasks run on a website | 3 | 30 |

- Over a user, conversation or message limit: `429 {"error":"rate limited"}`. Nothing was saved and nothing will be answered; show something like "Too many messages for now, please try again later". Don't retry automatically.
- Over the task limit: no `429`; the message is accepted (`202`) and the assistant replies "The public demo has reached today's limit. Please try again tomorrow."
- A task needing an ID number (Aadhaar, PAN, voter ID, ...), a password login or an upload gets the reply "In the public version I can't do this one: ..." (Hinglish when the user writes Hinglish). No task starts.
- Only one guest task runs at a time: while one runs, another visitor gets "The public version is busy with another visitor's request right now. Please try again in a few minutes."
- When asked for an OTP or captcha, send just the code: anything else gets "Please send only the code, with no other words." and the prompt stays open. A guest task waiting on the visitor ends after 5 minutes.
- Guest replies are otherwise the same as the owner's: poll `GET .../messages` as usual.

## Testing the UI

- **Planning and questions** work any time: send "my electricity bill is wrong" and you get a question back within a few seconds.
- **A full task** needs the WhatsApp bridge server switched on (the project owner starts it in the AWS console). If it's off, a task shows "On it, opening the website now." and then, after 10 minutes, a "website stopped responding" message. That is expected.
- To see a full task without the real executor, the owner can run the simulator (`npm run fake-instinct -- --scenario otp`) with the bridge off; then answer the OTP request with `482913`.

## Example (fetch)

```js
const API = "https://exkm5xcvge.execute-api.ap-south-1.amazonaws.com";
// Owner: send the key. Public guest: leave the header out entirely (an empty API_KEY means guest).
const headers = { "content-type": "application/json", ...(API_KEY ? { "x-api-key": API_KEY } : {}) };

const { userId } = await (await fetch(`${API}/users`, { method: "POST", headers, body: JSON.stringify({ profile: { full_name: "Asha Verma" } }) })).json();
const { conversationId } = await (await fetch(`${API}/conversations`, { method: "POST", headers, body: JSON.stringify({ userId }) })).json();
await fetch(`${API}/conversations/${conversationId}/messages`, { method: "POST", headers, body: JSON.stringify({ text: "my electricity bill is wrong" }) });

let cursor = null;
setInterval(async () => {
  const q = cursor ? `?after=${encodeURIComponent(cursor)}` : "";
  const res = await (await fetch(`${API}/conversations/${conversationId}/messages${q}`, { headers })).json();
  for (const m of res.messages) render(m); // your UI
  cursor = res.cursor;
}, 2000);
```
