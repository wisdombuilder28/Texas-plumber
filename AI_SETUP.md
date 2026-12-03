# N.D. Flow: AI assistant and Enquiries — setup guide

Nothing to install. This is built on what you already run: plain HTML/CSS/JS, Firebase, Vercel and your admin login.

## 1. What you now have

- **A chat window on every public page** (bottom-right, just above the gold contact button). It answers questions about your services, finds out what the job is, sends emergencies straight to call/WhatsApp, offers a real person at any time, and can pass the visitor's details to you.
- **Admin → Enquiries**: everyone who sent their details. Search, filter, change status, private notes, Call / WhatsApp / Email buttons, and Delete.
- **Safe by design**
  - The assistant only knows the facts in `api/_lib/knowledge.js`. It never gives prices, arrival times, guarantees or licence numbers, and says "I can't confirm that" instead of guessing.
  - Emergencies, "let me talk to a person" and attempts to hijack the assistant get fixed answers with **no AI call at all**.
  - Names, phone numbers and emails are never sent to the AI company. Details are saved only after the visitor ticks the consent box.
  - Nobody can read or write enquiries from a browser. Only your server can, and it checks that you are an admin first.
- **If the AI is off or busy** (no key, free limit reached, Groq down) the chat still works: fixed answers, call/WhatsApp buttons and the details form.

## 2. Files: what goes where

**New files** (add these, they don't exist yet)

| File | Goes in |
|---|---|
| `api/chat.js`, `api/lead.js`, `api/enquiries.js` | the `api` folder |
| `http.js`, `ratelimit.js`, `firebase.js`, `knowledge.js`, `safety.js`, `assistant.js`, `leads.js` | `api/_lib/` |
| `errors.js`, `groq.js`, `providers.js` | `api/_lib/ai/` |
| `chat-widget.js`, `chat-widget.css` | project root (next to `index.html`) |
| `enquiries.html`, `enquiries.css` | `admin/` |
| `enquiries-admin.js` | `admin/js/` |
| `AI_SETUP.md` (this file) | project root |
| `ai-safety.test.js`, `ai-endpoints.test.js`, `ai-static.test.js` | `tests/` |
| `fake-cloud.js` | `tests/helpers/` |

**Replaced files** (overwrite the existing one; each change is small)

| File | What changed |
|---|---|
| `nav.js` | a small loader added at the very bottom that loads the chat window after the page has finished loading. Nothing else changed. |
| `sw.js` | version `ndflow-v21`; the two chat files added to the offline list |
| `vercel.json` | time limits for the three new functions |
| `firestore.rules` | an explicit "closed to everyone" rule for `enquiries` (see section 5) |
| `package.json` | one new script, `test:ai` |
| `.vercelignore` | `AI_SETUP.md` added, so this guide isn't published on your website |
| `admin/dashboard.html`, `admin/gallery.html`, `admin/videos.html` | an **Enquiries** link replaces the dead "Messages — Soon" placeholder. The dashboard also gets a "View enquiries" shortcut and a 5th bottom-bar button. |

You now have 6 serverless functions (analytics, engagement, videos, chat, lead, enquiries). The free Vercel plan allows 12.

## 3. Dependencies

None. No `npm install`, no new packages. The server code uses only Node's built-in `crypto` and `fetch`.

## 4. Vercel environment variables

Vercel → your project → **Settings → Environment Variables**. Tick **Production** (and **Preview** if you test on preview links).

| Name | Needed? | Value |
|---|---|---|
| `GROQ_API_KEY` | yes, new | Create one at console.groq.com → API Keys. It starts with `gsk_`. Put it **only** in Vercel, never in GitHub, a code file, a chat or a screenshot. If it ever leaks, delete it in the Groq console and make a new one. |
| `GROQ_MODEL` | yes, new | A model id from Groq's model list (console.groq.com/docs/models). The code is written with `openai/gpt-oss-20b` in mind, an open model that Groq hosts on its free plan. You need no OpenAI account. If Groq retires a model, change this value and redeploy. No code edit. |
| `AI_PROVIDER` | optional | `groq` (the default). Only used when you add Gemini later. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | already set | Reused to save and read enquiries. Nothing to change. |

**After saving, redeploy** (Deployments → ⋯ → Redeploy). Vercel applies new variables only to new deployments.

## 5. Firebase changes

- **Nothing is required.** No new keys, no indexes, nothing to create. The `enquiries` collection appears by itself when the first enquiry is saved.
- **Recommended:** publish the updated `firestore.rules` (Firebase console → Firestore → Rules). It adds an explicit rule that `enquiries` is closed to every browser, you included. Your server reads it through the admin service account, which the rules don't apply to. The old catch-all rule already blocked it, so this only makes the intent explicit.
- **Admin access** is the same as for your dashboard: the signed-in account must have a document in the `admins` collection. The server checks that again on every request. Anonymous visitors are always refused.

## 6. Deploy

1. Add the new files and replace the changed ones (section 2), commit to GitHub.
2. Add `GROQ_API_KEY` and `GROQ_MODEL` in Vercel (section 4).
3. Redeploy, then publish the rules (section 5, optional).
4. Do the check in section 7.

Deploy everything together. If a variable is missing the site still works: the assistant just runs in "no AI" mode.

## 7. After deploying: a 10-minute check

I could not reach the real Groq or the real Firestore from where I built this, so everything was tested against faithful stand-ins. These steps check the two real services. Do them once.

1. Open `https://nd-flow-plumbing.vercel.app/api/chat` in your browser. You should see `"ok":true` and `"aiReady":true`. If `aiReady` is `false`, the two Groq variables are missing or misspelled, or you haven't redeployed since adding them.
2. On the site, open the chat. Ask *"What services do you offer?"* and *"Do you work in Enugu?"* (yes, it's on your site). Then *"Do you work in Kano?"* (it should say it can't confirm and offer the team).
3. Ask *"How much to fix a leaking tap?"* It must give **no price** and offer the team.
4. Type *"my pipe burst and water is everywhere"*. A red emergency card with Call now and WhatsApp appears at once (no AI involved).
5. Tap **Send my details**, fill it in, tick the consent box, send. Then open **Admin → Enquiries** on your phone: the enquiry is there. Change its status, add a note, reload the page.
6. Open `/admin/enquiries.html` in a private tab. You should be sent to the login page.
7. Vercel → your project → **Logs**. Look for `[chat] ok source=ai tokens=…` lines. `AI is not configured` means step 1 failed. `provider setup problem` means a wrong key or model name.

## 8. Confirm these facts before you go live

Every fact the assistant states was taken from your own website. That makes them *published*, but not yet *confirmed by you*. A wrong answer here is said in your company's name, so please read this list.

| The assistant says | Taken from | Check |
|---|---|---|
| The emergency line is answered live, 24 hours a day, 7 days a week | Home, Contact | Is that really true? |
| You are a licensed and insured plumbing contractor (no numbers given) | Home footer | True? Do you want licence details stated? |
| Upfront pricing: clear quotes agreed before work starts | Why Us, About | Still your policy? |
| You work across Lagos, Port Harcourt, Enugu, Imo, Anambra "and beyond" | About page | Is that the full, correct list? |
| You stand behind your work (no formal warranty terms) | Why Us | OK as worded? |
| Diaspora and global clients can instruct you remotely, with WhatsApp updates and photos | About, Home | True? |
| You serve homes, offices, estates, hotels, schools, places of worship and more | Who We Serve | OK? |
| WhatsApp is the fastest way to reach you; +234 901 683 6967 is both phone and WhatsApp | Contact, footer | Correct? |

**What it does NOT know, and says so:** any price or fee, whether inspections are free, payment methods, warranty terms, licence numbers, years in business, arrival times, towns outside the list above, a street address, brands, gas work. To teach it one, add it to `FACTS` in `api/_lib/knowledge.js` and delete the matching line from `NOT_PUBLISHED`. Only add what you have confirmed.

**Also your call:**
- The consent sentence visitors tick: *"I agree that N.D. Flow Plumbing Co. may store the details I'm sending and use them to contact me about this enquiry."* Edit it in `api/_lib/leads.js` and change `CONSENT_VERSION` next to it whenever you do.
- The **Delete** button in Enquiries is an addition you didn't ask for (two taps, cannot be undone). Remove it if you'd rather not have it.
- I replaced the dead "Messages — Soon" placeholder in the admin menu with the Enquiries link.

## 9. Privacy: what goes where

- **To Groq:** your facts file plus the visitor's recent chat messages, after phone numbers, email addresses, links and "my name is…" introductions are removed. This is pattern-based and not perfect: a name typed with no lead-in, or digits spelled out in words, can slip through. That is why the chat window tells visitors not to type contact details and gives them a separate form that never touches the AI.
- **Saved in Firestore (`enquiries`):** name, phone, email, area, service, message, preferred contact method, urgent flag, page, status, your notes, and the consent record (yes, wording version, time).
- **Not saved on your server:** chat transcripts. They live only in the visitor's own browser tab (up to 2 hours, contact details stripped). Server logs hold counts and timings, never message text.
- **Deleting:** nothing is deleted automatically. Use Delete in Enquiries when you no longer need one. Consider a retention rule (for example, delete after 12 months) and a short privacy page. Nigeria's data protection law (NDPA 2023) expects a clear purpose and a way for people to ask for their details to be removed. I'm not a lawyer, so check the wording with one if this matters to the client.
- **You are not notified** when an enquiry arrives. Open Admin → Enquiries (urgent ones are marked red). An automatic WhatsApp or email alert is a sensible next step.

## 10. Limits

**Groq free plan.** It has small per-minute and per-day allowances that depend on the model and can change. Check yours at console.groq.com → Settings → Limits. When I checked, the model above allowed roughly 30 requests a minute, 1,000 a day and 8,000 tokens a minute. Each question uses about 2,000 tokens (the facts file travels with it), so a burst of visitors can use the minute's allowance quickly. When Groq says "too many", the chat shows "the assistant is busy" with call/WhatsApp buttons, and the server stops calling Groq for the time Groq asks (5 seconds to 2 minutes). Emergencies and the details form keep working throughout.

**Limits built into your server**

| What | Limit |
|---|---|
| Chat messages per visitor | 10 a minute, 90 an hour |
| AI calls, whole site | 60 a minute (protects your free allowance) |
| Details form per visitor | 8 per 10 minutes, 30 a day |
| One visitor message | 600 characters; the AI sees only the last 8 messages |
| AI answer | at most 700 characters / 600 tokens |
| Request size | 12 KB (chat), 8 KB (form) |

These counters live in each server instance's memory and reset when Vercel starts a fresh one. That is fine for a small business site. A shared store can be added later if you ever need stricter limits.

## 11. Changing things later

| I want to… | Do this |
|---|---|
| Change what the assistant knows | Edit `api/_lib/knowledge.js`, commit. It is live after the redeploy. |
| Switch the chat off everywhere | In `nav.js`, set `const ENABLE_CHAT = false;` |
| Run without AI (fixed answers only) | Delete `GROQ_API_KEY` in Vercel and redeploy |
| Change the AI model | Change `GROQ_MODEL` in Vercel and redeploy |
| Add Gemini later | Add `api/_lib/ai/gemini.js` and register it in `providers.js`; the 3 steps are written at the top of `providers.js`. Then set `AI_PROVIDER=gemini`, `GEMINI_API_KEY`, `GEMINI_MODEL`. No other file changes. |
| Restyle the chat window | `chat-widget.css`. Every rule starts with `.ndc-`, so nothing else on the site is touched. |

## 12. Tests

```
npm run test:ai
```

Runs 102 checks in a few seconds, offline: 87 behaviour tests of the server code (with a fake Groq and a fake Firestore) and 15 safety scans (no key or secret in any public file, enquiries rules closed, no new packages, the offline file list is valid, and more). Add the `tests` folder to your repo; `.vercelignore` keeps it off your website.

I also ran 71 checks in a real browser, mostly at phone size (38 on the chat window, 33 on the Enquiries page). That test rig needs extra tools, so it isn't included.

The existing `npm test` script points at `tests/engagement.test.js`, which isn't in the project. I left it alone.

## 13. Known limits

- **Real Groq and real Firestore were not tested** from where I built this. Section 7 covers it.
- Enquiries load 50 at a time, and search/filters work on what is loaded. Tap "Load older enquiries" to go further back.
- No automatic alert when an enquiry arrives (see section 9).
- Pattern-based safety checks are best-effort. The model is told what it may say, and a final check blocks replies that state a price, guarantee, arrival time, licence or unlisted town, but no filter is perfect. Read your chat logs in the first weeks.

## 14. Troubleshooting

| You see | Likely cause | Fix |
|---|---|---|
| `aiReady:false` at `/api/chat`, or the chat only gives fixed answers | `GROQ_API_KEY` or `GROQ_MODEL` missing, misspelled, or not redeployed | Add them, then redeploy |
| Logs: `provider setup problem … HTTP 401` | Wrong or revoked key | Make a new key in the Groq console |
| Logs: `provider setup problem … HTTP 404` | `GROQ_MODEL` is wrong or retired | Pick a current one from Groq's model list |
| "The assistant is busy" often | Free allowance used up | Wait, choose a model with a bigger allowance, or upgrade Groq |
| Form says it couldn't save | Firestore or service-account problem. Logs show `[lead] FIREBASE_SERVICE_ACCOUNT_JSON is missing or unreadable` | Check that variable in Vercel |
| Enquiries page: "isn't in the Firestore admins collection" | Your login has no document in `admins` | Same fix as for the dashboard |
| Enquiries page: "Not connected" | Service-account variable missing | Check it in Vercel and redeploy |
| Old look, or no chat window after a deploy | Your phone cached the old files | Close all tabs of the site, reopen. `sw.js` is versioned, so it updates itself. |
| A wrong business fact | Not in, or wrong in, `knowledge.js` | Edit it there |
