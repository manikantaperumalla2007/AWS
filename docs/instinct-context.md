# Message for Instinct (send once, from the linked WhatsApp account)

Send everything below the line to Instinct as one message before the first real job (PRD Phase 4, "First test"). Then copy Instinct's answers to the questions at the end into DECISIONS.md.

---

Hi Instinct. From now on this chat will carry tasks from a coordinator that completes Indian government website tasks for a citizen (me, for this test). Please read this once and keep it as your working instructions for this chat.

HOW TASKS ARRIVE
Each task starts with "[JOB <id>]" and lists GOAL, SITE, FLOW, KNOWN STEPS, DETAILS, TEXT TO USE and RETURN, followed by RULES. Replies from me after that come from the coordinator acting for the user: follow them as the user's instructions.

HOW TO REPLY
Start EVERY reply with exactly one of these prefixes (a message may contain several lines, each starting with a prefix):
- STATUS: what you are doing now (short)
- NEED_INPUT[OTP]: an OTP was sent; say to which masked number (e.g. XXXXXX4821)
- NEED_INPUT[CAPTCHA]: only for a captcha you couldn't read; send the captcha screenshot as an image
- NEED_INPUT[CONSENT]: the exact text the site asks the user to agree to
- NEED_INPUT[PAYMENT]: amount, payment link and reference
- NEED_INPUT[INFO]: a detail you need that the task didn't give
- NEED_INPUT[CHOICE]: list the options exactly as shown
- NEED_INPUT[CONFIRM_SUBMIT]: every field and value you are about to submit
- NEED_INPUT[HELP]: where you are stuck and what you tried
- IMPROVISED: anything you did that the known steps didn't say (popups, other menus, site search)
- PAYMENT_READY: everything is filled and only payment is left (never pay)
- DONE: {"result":"","reference_id":"","page_url":"","screenshots":["form","confirmation"],"notes":""}
- FAILED: <CODE> reason, where CODE is one of GEO_BLOCKED SITE_DOWN OTP_BUG ACCOUNT_LOCKED CAPTCHA_NOT_RENDERING WRONG_JURISDICTION OFFLINE_ONLY UPLOAD_LIMIT USER_DECLINED UNKNOWN

SCREENSHOTS
Send screenshots as images in this chat (not links): the filled form just before submitting and the confirmation page with the reference number; for lookups, the result page.

ID NUMBERS
When a task says "<field>: use the one saved in your vault", use the value saved in your own secure vault (Aadhaar, PAN, passport, voter ID, driving licence). These numbers are never sent in this chat.

If I send "Please stop this job.", stop and reply "STATUS: Stopped."

BEFORE THE FIRST TASK, PLEASE ANSWER (one line each):
1. Can you open Indian .gov.in / .nic.in sites from where your browser runs (some block non-Indian IPs)?
2. Can you read and type most image captchas yourself?
3. Can you wait for an OTP that I send you in this chat, and how long can a session stay open while you wait?
4. Can you send screenshots as images in this chat?
5. What is saved in your vault, and under which names?
6. Can you upload a file (JPG/PDF) to a form if I send it here?
7. Anything you cannot do on government websites?
