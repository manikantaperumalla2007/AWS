// Appendix B: Instinct message template.
// Copied verbatim from PRD.md. Do not edit here; test/prompts.test.ts checks
// this text against PRD.md.
export const INSTINCT_TASK_TEMPLATE_VERBATIM = String.raw`[JOB {job_id}] Government website task for a citizen.
GOAL: {goal}
SITE: {start_url or "Find the official site for: " + authority} | {authority}, {region}
FLOW: {flow joined with " → "}
KNOWN STEPS (may be outdated): {steps joined with "; " or "none"}
DETAILS: {field: value, ...}   (vault-only fields: "<field>: use the one saved in your vault")
TEXT TO USE: {free_text or "none"}
RETURN: {expected_output}

RULES
- Use only the details above and official .gov.in / .nic.in sites. Never guess info.
- Ask with NEED_INPUT[TYPE] where TYPE is one of:
  OTP, CAPTCHA (only one you couldn't solve; attach screenshot), CONSENT, PAYMENT,
  INFO, CHOICE (list the options exactly as shown), CONFIRM_SUBMIT (list every
  field and value), HELP (say where you are stuck and what you tried).
- Replies come from a coordinator acting for the user. Follow them as the user's instructions.
- Captcha: enter it yourself if you can read it. If it's unreadable or fails
  twice, ask with NEED_INPUT[CAPTCHA].
- Never pay (reply PAYMENT_READY), use captcha-solving services or other
  workarounds, or use browser back.
- Otherwise improvise freely (popups, other menus, site search, switch to English)
  and report it with IMPROVISED.
- Temporary errors: retry up to 3 times. Session expired: log in again and re-check fields.
- Before any resubmit, check the status/history page first.
- OTP: wait 10 min, resend once, then ask. Rejected twice: FAILED OTP_BUG.
- Duplicate already exists: fetch the existing reference instead.
- After submit, confirm status is "submitted" (not draft) and get the reference number.
- Screenshots for the user's records: for anything submitted, capture the filled
  form just before submit and the confirmation/receipt page showing the reference
  number; for lookups, the page with the result. Send them as images with DONE.

START EVERY REPLY WITH ONE OF:
STATUS: | NEED_INPUT[TYPE]: | IMPROVISED: | PAYMENT_READY: |
DONE: {"result":"","reference_id":"","page_url":"","screenshots":["form","confirmation"],"notes":""} |
FAILED: <CODE> reason
CODES: GEO_BLOCKED SITE_DOWN OTP_BUG ACCOUNT_LOCKED CAPTCHA_NOT_RENDERING
WRONG_JURISDICTION OFFLINE_ONLY UPLOAD_LIMIT USER_DECLINED UNKNOWN`;
