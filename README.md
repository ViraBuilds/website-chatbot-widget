# website-chatbot-widget

A free, embeddable FAQ chat widget for small-business websites. One script tag, zero dependencies, no account, no API key. It answers visitors **only** from the FAQ list you write, and when it doesn't know, it says so honestly and hands off to your Telegram, phone or WhatsApp — it never invents an answer.

- **Live demo (with a point-and-click setup editor):** https://virabuilds.github.io/website-chatbot-widget/
- **Source / issues:** https://github.com/ViraBuilds/website-chatbot-widget
- **License:** MIT

## Why

Intercom/Drift-style starter plans charge small businesses a monthly fee mostly to answer the same ten questions: opening hours, prices, parking, booking. This widget does exactly that one job for free, locally in the visitor's browser. It is deliberately not a "chatbot brain" — it's a careful keyword matcher that refuses to guess, so nothing gets invented on your behalf.

## What's in this repo

| File | What it is |
| --- | --- |
| `index.html` | Demo page + a setup editor that builds your embed snippet. Self-contained; loads `./widget.js`. |
| `widget.js` | The embeddable widget itself. One script tag, Shadow DOM, works offline after load. |
| `worker.js` | **Optional** Cloudflare Worker for AI-mode matching. The widget works fully without it. |
| `README.md` | This file. |
| `LICENSE` | MIT. |
| `.gitignore` | Sensible defaults. |

## Quick start (local mode — no server, no key)

1. Open the [demo page](https://virabuilds.github.io/website-chatbot-widget/) and fill in the editor: business name, greeting, 8–10 FAQ question/answer pairs, and your Telegram / phone / WhatsApp hand-off details. Your draft is saved in your browser's localStorage (nothing is uploaded).
2. Copy the generated embed snippet from the **Embed** section.
3. Paste it into your site just before `</body>`. It looks like this (the editor escapes the JSON for you — you can paste it exactly as generated):

```html
<script src="https://virabuilds.github.io/website-chatbot-widget/widget.js" data-config='{"businessName":"Fade &amp; Co. Barbers","greeting":"Hi! Ask me about the shop.","faqs":[{"q":"What are your opening hours?","a":"Monday to Friday 9:00-18:00, Saturday 9:00-16:00, closed Sundays."},{"q":"How much is a haircut?","a":"Classic cut £18, skin fade £22, beard trim £10."}],"telegram":"fadeco_barbers","phone":"+44 20 7946 0018","accentColor":"#0f766e","position":"bottom-right"}'></script>
```

4. To change the FAQs later: open the demo page editor again (your draft is still there), adjust, and paste the new tag over the old one. You can also **Export JSON** from the editor and re-import it on any machine.

### Hosting your own copy

Push this repo (or just `widget.js` + `index.html`) anywhere static — GitHub Pages works well: *Settings → Pages → Deploy from a branch*. Then point the snippet's `src` at your own URL, e.g. `https://yourname.github.io/website-chatbot-widget/widget.js`. The demo page is a template you can customise.

## Config reference

The whole configuration is a JSON object in the `data-config` attribute of the script tag.

| Key | Type | Default | What it does |
| --- | --- | --- | --- |
| `businessName` | string | `"This business"` | Shown in the widget header and in messages. Max 80 chars. |
| `greeting` | string | auto | First message when the chat opens. Max 300 chars. |
| `faqs` | `[{q, a}]` | `[]` | **The only source of answers.** Up to 100 pairs; q ≤ 200 chars, a ≤ 1500 chars. |
| `telegram` | string | — | Telegram **username** (4–32 letters/digits/underscore, no `@`, no links). Adds a t.me button. |
| `phone` | string | — | Phone with country code, e.g. `+44 20 7946 0018`. Adds a call button. |
| `whatsapp` | string | — | Full international number, e.g. `+44 7700 900123` (no leading zero). Adds a wa.me button. |
| `accentColor` | string | `"#4f46e5"` | Hex colour (`#rgb` or `#rrggbb`) for the button, header and bubbles. |
| `position` | string | `"bottom-right"` | `"bottom-right"` or `"bottom-left"`. |
| `workerUrl` | string | `""` | Optional **https** URL of your deployed `worker.js` (AI mode below). |

Hand-off safety: links are never taken from config as raw URLs. The widget rebuilds `https://t.me/…`, `tel:+…` and `https://wa.me/…` from validated usernames/phone digits only; values like `javascript:alert(1)` or `data:…` are rejected and the button simply doesn't appear.

## JavaScript API

Besides the `data-config` attribute, `widget.js` exposes `window.FAQWidget`:

| Method | What it does |
| --- | --- |
| `FAQWidget.init(config)` | Start (or restart) the widget with a config object. |
| `FAQWidget.update(config)` | Live-apply a new config; the conversation is kept. |
| `FAQWidget.destroy()` | Remove the widget from the page completely. |
| `FAQWidget.open()` / `close()` / `toggle()` / `isOpen()` | Panel control. |
| `FAQWidget.send(text)` | Open the panel and act as if a visitor typed this. |
| `FAQWidget.matchQuestion(text, faqs?)` | Run the local matcher directly (handy for testing). Returns `{kind, ...}`. |
| `FAQWidget.getConfig()` | The sanitised config currently in use. |
| `FAQWidget.version` | Semver string. |

## Optional AI mode (Cloudflare Worker)

Local matching is keyword/fuzzy based. If you want questions phrased very differently from your FAQ titles to still be answered — while still never inventing anything — deploy the tiny `worker.js` to Cloudflare Workers and add `"workerUrl": "https://your-worker.your-account.workers.dev"` to the config. The worker receives `{question, faqs, businessName}`, runs a strictly-prompted model over **your FAQ text only**, and returns either an answer or a clear "unknown" that makes the widget show the honest don't-know message with hand-off buttons. On any error, timeout or bad response, the widget silently falls back to local matching.

Two backends are supported (picked automatically, in this order):

1. **Cloudflare Workers AI (free tier):** bind Workers AI as `AI` and the worker uses `@cf/meta/llama-3.1-8b-instruct` at no extra cost within the free allocation (see Honest limits below for the published figure).
2. **Bring-your-own Z.ai key:** store your key as a secret named `ZAI_API_KEY`; the worker calls Z.ai's chat completions endpoint (`https://api.z.ai/api/paas/v4/chat/completions`, `Authorization: Bearer` header) with the `glm-5.3-flash` model by default — override with a `ZAI_MODEL` variable. You pay Z.ai directly for usage.

### Deploy with wrangler (CLI)

```
npm install -D wrangler
npx wrangler login
```

Create a `wrangler.toml` next to `worker.js`:

```
name = "website-chatbot-widget-ai"
main = "worker.js"
compatibility_date = "2025-01-01"

[vars]
ALLOWED_ORIGIN = "https://your-site.example"   # or "*" (default) for any origin
RATE_LIMIT_PER_MIN = "20"

[ai]
binding = "AI"
```

Then:

```
npx wrangler deploy
npx wrangler secret put ZAI_API_KEY    # only if you use the Z.ai path
```

### Deploy from the dashboard (no CLI)

Cloudflare Dashboard → Workers & Pages → Create → Worker → paste `worker.js` → Deploy. Then:
Settings → Bindings → add an **AI binding** named `AI` *or* a **secret** named `ZAI_API_KEY`; Settings → Variables → add `ALLOWED_ORIGIN` and `RATE_LIMIT_PER_MIN`.

The worker also handles CORS (configure `ALLOWED_ORIGIN`), basic per-IP rate limiting (best-effort — see the note in its header), input size limits, and JSON error responses, and it never logs conversations.

## Honest limits

- **Local matching is keyword-based, not a real AI brain.** It normalises text, strips stopwords, and scores token overlap plus prefix/small-edit-distance similarity. It does not understand grammar, synonyms beyond word stems, or anything not literally in your FAQ text. We chose this over pretending: when confidence is below the threshold, it says it doesn't know.
- **It only knows the FAQs you give it.** Below the confidence threshold it answers "I don't know the answer to that yet…" and shows your hand-off buttons. One unmatched meaningful word in the question (e.g. "dogs" in "do you sell gift cards for dogs?") is enough to reject a match.
- **Optional AI mode depends on the provider's free tier.** Cloudflare's published free allocation for Workers AI is **10,000 Neurons per day** (Cloudflare's published figure — how many chats that equals depends on the model's Neurons-per-token pricing on their pricing page, so we won't invent a chats-per-day number). Note: we did not verify a live AI call inside a Cloudflare account while preparing this release, because no API key was available in our test environment; the worker's request handling, validation, CORS and rate limiting were tested locally against stubbed bindings, and the widget's fallback path was tested end-to-end. The Z.ai path is bring-your-own-key at Z.ai's prices.
- **No analytics, no tracking, no cookies.** The widget and the demo page contain no analytics of any kind.
- **Local mode stores and sends nothing.** Conversations happen entirely in the visitor's browser and are gone on reload. In AI mode, the visitor's question plus your FAQ list are sent only to *your own* worker; nothing is logged there.
- **Answers render as plain text only.** The widget deliberately does not render markdown, links or HTML in answers — every string goes through `textContent`, so config or model output cannot inject markup.
- **Accessibility:** the panel uses dialog/log semantics, Esc closes it, focus moves in on open and returns to the button on close, and animations respect `prefers-reduced-motion`. Mobile panels go full-width below 480px.

## Support the project

If this saved you a monthly subscription, a small tip helps keep it free. Sent on-chain, no middlemen:

- **TON:** `UQAdlJHWw-2wkhmYEQDVb-bfsNdwKEFfF5T4MtuBSw5GJrdD`
- **EVM:** `0xf38cAF0757B611fD625cA2c392b24D79025D62c9`

## License

MIT — see [LICENSE](LICENSE). Copyright ViraBuilds 2026.

![Live demo of website-chatbot-widget](https://api.microlink.io?url=https%3A%2F%2Fvirabuilds.github.io%2Fwebsite-chatbot-widget%2F&screenshot=true&meta=false&embed=screenshot.url)
