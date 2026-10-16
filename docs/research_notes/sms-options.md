# SMS for pi-term: options for a Bangladesh-based owner

Research date: 2026-10-16. Prices are as listed on that date unless a source gives its own date. Most Bangladesh rules come from secondary sources; I found no primary BTRC circular. Weak or conflicting sourcing is flagged. For how commercial assistants (Poke, Lindy) use SMS as a channel, see [commercial_assistants.md](Always%20on%20agent%20feature%20gaps/commercial_assistants.md#channels-where-you-can-talk-to-it).

## Summary

- **Recommendation: SMS is optional. Build it only as an outbound alert fallback.** Telegram already gives a free, two-way, instant channel. Web Push is the backup. SMS adds value mainly when the phone has no data.
- **If you add it, send through a local Bangladesh gateway, not Twilio and the like.** Alpha SMS costs ৳0.40 per segment at its entry slab. Its API is one HTTPS GET with an `api_key`, and its docs mention no IP whitelist. That fits a Worker. ([pricing](https://sms.bd/Pricing/), [API](https://www.alpha.net.bd/SMS/API))
- **International APIs are a poor fit.** They charge about $0.28 to $0.60 per message to +880. Since 2025-09-08 they also need a registered alphanumeric sender ID on Grameenphone, Robi and Teletalk. Registration asks for business documents and takes about 3 weeks. ([Twilio BD guidelines](https://www.twilio.com/en-us/guidelines/bd/sms), [Plivo BD pricing](https://www.plivo.com/sms/pricing/bd/))
- **Two-way SMS needs a real SIM.** Licensed A2P routes in Bangladesh do not take replies. The practical inbound path is a spare Android phone with a cheap local SIM running a gateway app (textbee, SMSGate or httpSMS), which posts received texts to a webhook. ([Telerivet](https://www.telerivet.com/blog/bangladesh-sms-compliance-btrc-masking), [textbee BD](https://textbee.dev/sms-gateway/bd))
- **Skip** WhatsApp Cloud API, iMessage from the Mac runner, and email-to-SMS. Reasons are in each section below.

## Comparison

| Option | Cost to a BD number | Setup effort | Two-way? | Works when the Mac sleeps? |
|---|---|---|---|---|
| Local gateway: Alpha SMS (non-masking) | ৳0.40/segment at the ৳1,500 entry slab, down to ৳0.31 | Low: prepaid account, one HTTPS call | No | Yes (Worker calls it) |
| Local gateway: Automas (non-masking) | ৳0.23 to ৳0.26/segment, ৳5,000 minimum | Low: NID copy, no trade licence | No | Yes |
| Android gateway + spare local SIM (textbee, SMSGate, httpSMS) | Local SIM rate (e.g. GP ৳93 for 500 SMS/month), gateway free tier or about $10 to $15/month | Medium: spare phone kept on and online | Yes | Yes (needs the phone, not the Mac) |
| Plivo | $0.2824 to $0.4599 by network | High: sender ID registration, 15 to 20 days | No | Yes |
| Telnyx | $0.368 | High: sender ID registration with business docs | No | Yes |
| Vonage | $0.43034 | Unknown: BD rules not retrieved | Unknown | Yes |
| Sinch | $0.44065 | Unknown: BD rules not retrieved | Unknown | Yes |
| AWS End User Messaging | $0.51023 | High: SigV4 signing; registration rules conflict | No | Yes |
| Twilio | $0.5962/segment (not confirmed first-hand) | High: sender ID registration, about 3 weeks | No | Yes |
| Mac runner + Messages.app | Free (iMessage) or your carrier plan (SMS) | Medium-high; iPhone owners only | Yes, fragile | No |
| WhatsApp Cloud API | About $0.004 to $0.011 per template message (rates disputed) | High: Meta Business setup, template approval | Yes, with a 24-hour window | Yes |
| Email-to-SMS | n/a | n/a | n/a | Dead, and US-only |

Sources are in the sections below.

## Bangladesh rules that shape every option

- **Aggregators.** All A2P (application-to-person) SMS must go through BTRC-listed aggregators. ([Telerivet](https://www.telerivet.com/blog/bangladesh-sms-compliance-btrc-masking); the article is dated 2026-01-23 but mentions "mid-2026", so its date is shaky.)
- **Enforcement.** In March 2026 BTRC cancelled the enlistment certificates of 22 A2P aggregators. So check that a gateway is still listed before paying it. ([MEA Tech Watch](https://meatechwatch.com/2026/03/03/btrc-cancels-certificates-of-22-a2p-sms-service-providers-over-noncompliance/), [The Daily Star](https://tds-images.thedailystar.net/business/organisation-news/news/btrc-cancels-certificates-22-sms-service-companies-4119116); seen through search summaries only.)
- **Masking vs non-masking.** Masking shows a brand name (up to 11 characters) and suits transactional messages. Non-masking shows an 11-digit number and is meant for promotions. Promotional SMS is filtered against the do-not-call registry and sent 09:00 to 21:00. ([Telerivet](https://www.telerivet.com/blog/bangladesh-sms-compliance-btrc-masking), [Alpha masking](https://sms.bd/Masking_SMS), [Alpha non-masking](https://sms.bd/NonMasking_SMS))
  - Masking needs a trade licence, so it is effectively business-only. ([Alpha masking](https://sms.bd/Masking_SMS))
  - Whether alerts on a non-masking route could be filtered as promotional is unverified.
- **Content pre-approval.** An older, undated report says BTRC made bulk-SMS content pre-approval mandatory. ([Dhaka Tribune](https://www.dhakatribune.com/business/199115/btrc-makes-bulk-sms-content-pre-approval-mandatory)) Alpha's `content_id` is "required for bulk sms". A single-recipient send does not appear to need it, but this is unverified. ([Alpha API](https://www.alpha.net.bd/SMS/API))
- **Bangla costs more.** Bangla uses UCS-2, which fits 70 characters per segment instead of 160. Prices are per segment, so keep alerts short and in English where possible. ([Telerivet](https://www.telerivet.com/blog/bangladesh-sms-compliance-btrc-masking))
- **No inbound on A2P.** "Standard A2P channels in Bangladesh do not support inbound replies." ([Telerivet](https://www.telerivet.com/blog/bangladesh-sms-compliance-btrc-masking)) Twilio lists two-way as not supported. ([Twilio](https://www.twilio.com/en-us/guidelines/bd/sms))

## Option 1: local Bangladesh gateway (recommended for outbound)

**Alpha SMS (sms.net.bd, now sms.bd)**
- Non-masking ৳0.40 per SMS at the ৳1,500 entry slab (6-month validity), down to ৳0.31 at ৳90,000. Balance carries forward. ([pricing](https://sms.bd/Pricing/))
- API: `https://api.sms.net.bd/sendsms?api_key&msg&to`, plus report and balance endpoints. No IP whitelist is mentioned. ([API](https://www.alpha.net.bd/SMS/API))
- KYC for an individual on non-masking is not stated. Ask support before buying, on 09613 250 260 or by live chat. ([non-masking](https://sms.bd/NonMasking_SMS))
- No inbound endpoint is documented. ([API](https://www.alpha.net.bd/SMS/API))

**Automas**
- Non-masking ৳0.26 (minimum ৳5,000) down to ৳0.23 (minimum ৳20,000), with 1-year validity. ([non-masking](https://sms.automas.com.bd/non-masking)) The homepage advertises ৳0.24. ([homepage](https://sms.automas.com.bd/))
- Needs an NID copy; "No Trade License Required". ([non-masking](https://sms.automas.com.bd/non-masking))
- An API exists; its docs were not fetched. ([API docs](https://www.sms.automas.com.bd/api))

**Avoid gateways that need IP whitelisting.** BulkSMSBD requires it (error 1032). ([pub.dev](https://pub.dev/documentation/bulksmsbd/1.0.3/)) A Worker has no fixed egress IP, so such a gateway would have to be called through the Mac runner, which defeats "works while the Mac sleeps".

## Option 2: Android gateway with a spare local SIM (recommended if you want two-way)

- **textbee.** Send with `POST /gateway/send-sms`. Replies arrive by webhook or `GET /gateway/messages`. Free up to 300 a month; $14.99 for 5,000 (as of 2026-09-04). A Grameenphone pack is ৳93 for 500 SMS a month. Carriers may filter bulk patterns on consumer SIMs. ([textbee BD](https://textbee.dev/sms-gateway/bd)) MIT licence and self-hostable. ([textbee](https://textbee.dev/))
- **SMSGate (SMS Gateway for Android).** Apache-2.0. Local, public cloud or private-server modes. Incoming SMS arrive as an `sms:received` webhook. ([GitHub](https://github.com/capcom6/android-sms-gateway), [webhooks](https://docs.sms-gate.app/features/webhooks/))
  - The phone needs an outgoing connection to send webhooks. Battery optimisation can delay them. ([FAQ](https://docs.sms-gate.app/faq/general/))
  - Cloud relay pricing is unverified.
- **httpSMS.** AGPL-3.0, self-hostable. Send with `/v1/messages/send`; received SMS go to a webhook. Optional end-to-end encryption. ([site](https://httpsms.com), [GitHub](https://github.com/NdoleStudio/httpsms)) Pricing is unverified: the official page returned 404, and third parties list 200 SMS a month free. ([freetier.co](https://freetier.co/directory/products/httpsms))
- **SIM rules.** A local SIM needs NID biometric registration. ([textbee BD](https://textbee.dev/sms-gateway/bd)) A December 2025 report says the cap is 5 SIMs per NID from 2026-01-01. ([Dhaka Tribune](https://www.dhakatribune.com/bangladesh/399413/from-1st-january-2026-maximum-five-sims-per))
- **Use a spare phone, not your own.** If the gateway runs on your own phone, alerts become texts to yourself. A second SIM gives the agent its own number that you can text from anywhere, even without data. (This is a design inference from the research, not a sourced fact.)

## Option 3: international CPaaS (not recommended)

All need a registered alphanumeric sender ID for Bangladesh, and none sells a Bangladesh number that receives SMS.

- **Twilio.** $0.5962 per segment, per textbee's tracker (2026-09-04); Twilio's own page redirected to the US page for me. ([textbee tracker](https://textbee.dev/sms-pricing/twilio), [Twilio BD pricing](https://www.twilio.com/en-us/sms/pricing/bd)) Pre-registration is required on Grameenphone, Robi and Teletalk, takes about 3 weeks, and unregistered IDs are blocked since 2025-09-08. Two-way is not supported. ([guidelines](https://www.twilio.com/en-us/guidelines/bd/sms), [registration documents](https://support.twilio.com/hc/en-us/articles/360043173934-Documents-Required-and-Instructions-to-Register-Your-Alphanumeric-Sender-ID-in-Bangladesh))
- **Plivo.** Teletalk $0.2824, Grameenphone $0.2902, Robi $0.3924, Banglalink $0.4599. ([pricing](https://www.plivo.com/sms/pricing/bd/)) Registration by support ticket, with charges, 15 to 20 days. No two-way; delivery receipts "Unreliable". ([coverage](https://www.plivo.com/sms/coverage/bd/))
- **Telnyx.** $0.368 per part; inbound "N/A". ([pricing](https://telnyx.com/pricing/messaging)) Registration is mandatory, by email with a business registration document. ([guidelines](https://support.telnyx.com/en/articles/6596161-bangladesh-sms-guidelines))
- **Vonage.** $0.43034. ([pricing](https://www.vonage.com/communications-apis/sms/pricing/)) Bangladesh rules not retrieved.
- **Sinch.** $0.44065 (price date 2026-10-13). ([pricing](https://sinch.com/pricing/sms/)) Bangladesh rules not retrieved.
- **AWS End User Messaging.** $0.51023. ([price CSV](https://d1.awsstatic.com/onedam/marketing-channels/website/aws/en_US/business-applications/approved/documents/End-User-Messaging-SMS-Prices.ebc340b4d416d90832dd59629c4792b0deb6f8bc.csv)) AWS shows a sender ID with no registration flag, which conflicts with Twilio and Telnyx. Long codes and two-way are "No". ([AWS by country](https://docs.aws.amazon.com/sms-voice/latest/userguide/phone-numbers-sms-by-country.html))
- **A US number for inbound is also hard.** Twilio's sole-proprietor 10DLC brand needs a one-time code sent to a US or Canadian mobile number. ([FAQ](https://support.twilio.com/hc/en-us/articles/9550596959643-A2P-10DLC-Sole-Proprietor-Brands-FAQ)) Unverified toll-free numbers are blocked since 2024-01-31. ([Twilio](https://support.twilio.com/hc/en-us/articles/20212966914075))

## Option 4: Mac runner driving Messages.app (not recommended)

- AppleScript can send through Messages.app; the runner needs Automation permission. ([skills.sh](https://www.skills.sh/vinitu/macos-imessage-skill/macos-imessage), [Apple discussion](https://discussions.apple.com/thread/4322806))
- Green-bubble SMS needs an iPhone with Text Message Forwarding, on and connected. ([Apple](https://support.apple.com/HT208386)) It does not work for an Android owner.
- Reading replies means polling `~/Library/Messages/chat.db` with Full Disk Access, and decoding `attributedBody` since Ventura. ([fatbobman](https://fatbobman.com/en/posts/deep-dive-into-imessage/), [imsg](https://github.com/digimata/imsg))
- Messages to yourself reportedly arrive with no alert, and bots can loop on their own echoes. ([MacRumors forum](https://forums.macrumors.com/threads/messaging-my-ipad-from-my-iphone.1745138/), [loop report](https://claudeissues.com/issue/57004-bug-imessage-reply-loop-on-self-chats-keyed-on-receive-only-aliases))
- It stops when the Mac sleeps.

## Option 5: WhatsApp Cloud API (not recommended)

- Meta charges per delivered template message; non-template messages are free but only inside a 24-hour window opened by the user. ([Meta pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing.md)) So a proactive alert after a quiet day needs a pre-approved template.
- Bangladesh rates are disputed: $0.0113 utility from 2026-04-01 ([whautomate](https://whautomate.com/tools/whatsapp-business-api-pricing-calculator)) versus $0.0037 from 2026-10-01 ([ProPakistani](https://propakistani.pk/2026/09/15/meta-charges-pakistan-11x-more-than-india-for-whatsapp-business-messages/), search snippet only).
- Meta's terms bar AI providers from distributing general-purpose assistants since 2026-01-15. A private agent for its owner is a grey area. ([TechCrunch](https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform), [respond.io](https://respond.io/blog/whatsapp-general-purpose-chatbots-ban))
- It does nothing Telegram does not already do.

## Option 6: email-to-SMS (dead)

- These were US carrier gateways and are shutting down; AT&T ended its gateway on 2025-06-17. ([TextBolt](https://textbolt.com/blog/att-email-to-text-alternative/), [Sinch](https://sinch.com/engage/resources/business-messaging/email-to-text-shutdown-alternative/)) So the new `send_email` tool cannot reach a Bangladesh phone this way.

## What an implementation would look like in pi-term

It would mirror `send_email` (`src/email/extension.ts`, `src/email/recipients.ts`) and the Telegram webhook (`src/telegram.ts`).

- **Tool.** A `send_sms` extension, present only when its config is set (as `send_email` is absent without `EMAIL_FROM`).
  - Parameters: `to` (E.164 numbers, or `"me"` for the owner) and `text`.
  - Cap the length so one alert stays one or two segments; Bangla halves the budget.
  - Outbound call: one `fetch` to the chosen gateway. For Alpha that is `GET https://api.sms.net.bd/sendsms` with `api_key`, `to` and `msg`. ([Alpha API](https://www.alpha.net.bd/SMS/API)) For textbee it is `POST /gateway/send-sms`. ([textbee BD](https://textbee.dev/sms-gateway/bd))
  - Map gateway errors to plain lines, as `sendError` does for email. Alpha returns 417 for insufficient balance. ([Alpha API](https://www.alpha.net.bd/SMS/API))
- **Approval rule.** A `send_sms` branch in `src/approvals/approvals.ts`, shaped like the `send_email` one.
  - Texts only to the owner's number go without asking.
  - Any other number asks, and the approval shows the full text and recipients.
  - The owner's number comes from a var such as `SMS_OWNER`, normalised to E.164 in a shared helper, so the tool and the approval check agree (as `onlyOwner` does for email).
- **Delivery status.** Alpha returns a `request_id`; the AgentDO alarm could poll `/report/request/{id}/`. ([Alpha API](https://www.alpha.net.bd/SMS/API))
- **Inbound (Android gateway only).** A webhook route like `/telegram/webhook` in `src/index.ts`, e.g. `/sms/webhook`.
  - Check a shared secret in a header with constant-time comparison, as `secretMatches` does in `src/telegram.ts`.
  - SMSGate posts `sms:received`; textbee posts received messages. ([SMSGate webhooks](https://docs.sms-gate.app/features/webhooks/), [textbee BD](https://textbee.dev/sms-gateway/bd))
  - A text from the owner's number becomes a user message, like a Telegram message. Texts from other numbers are untrusted data: notify the owner, never act on them as instructions.
- **Secrets.** `wrangler secret put SMS_API_KEY` for the gateway key, and `wrangler secret put SMS_WEBHOOK_SECRET` for inbound. Non-secret config (`SMS_OWNER`, the gateway base URL) goes in `wrangler.jsonc` vars.
- **Routing alerts.** Telegram stays the default. SMS would be a fallback for urgent alerts, for example when a Telegram send fails.

## Open questions

1. Is SMS worth adding at all, given Telegram and Web Push already work? What alert would only SMS deliver?
2. Outbound only (Alpha or Automas), or two-way (spare Android phone and SIM)?
3. Will Alpha accept an individual on non-masking without a trade licence? Ask support before paying.
4. Is the chosen gateway still BTRC-listed after the March 2026 cancellations?
5. Does a single-recipient alert need content pre-approval (`content_id`)?
6. Do textbee or SMSGate sign their webhooks, or is a shared-secret header the only check? Not covered by this research.
7. Should the agent text people other than the owner at all, or should `send_sms` be owner-only in v1?
8. Is the owner on iPhone or Android? This only matters if Option 4 is ever reconsidered.
