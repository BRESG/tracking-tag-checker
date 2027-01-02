# Tracking tag checker

Paste a page address and see which tracking tags fire on it: Google Tag Manager, GA4, Google Ads, Meta and others, with plain-English fixes.

## Run it on your computer

Needs Node 20 or later and Google Chrome.

```bash
npm install
npm start
```

Open http://localhost:4310. To try it on a page with deliberate mistakes, run `node sample/serve.js` and check `http://localhost:4311/thank-you`.

## How it works

1. Opens the page in a real Chrome browser with no saved cookies.
2. Reads each known tracking request, then stops it before it is sent, so a check should not add visits or leads to the site's accounts.
3. Scrolls, and taps one phone, email and WhatsApp link. It never submits forms.
4. Groups events by account and lists what to fix. A check takes about 25 seconds.

## What it cannot see

- **Meta CAPI** and other server-to-server tracking. These need account access.
- **Meta delivery.** Meta's script does not send events in automated browsers. "Triggered" means the page asked the pixel to send the event.
- **Conversions that need a real form submission.** Opening a thank you page directly may not fire them.
- **Sites that block automated visits.** The tool says so and makes no claims about their tracking.
- **Tracking sent through custom addresses** in a format it does not recognise.

## Host it for the public

The Dockerfile turns on public mode (`PUBLIC=1`), which:

- only lets the browser reach public internet addresses
- allows 5 checks per visitor every 10 minutes and 90 a day in total
- runs one check at a time

Change these with `PER_VISITOR`, `PER_DAY` and `MAX_RUNNING`. Limits are kept in memory, so run one instance. Never host it without public mode.

Google Cloud Run, using a service account that has no permissions:

```bash
gcloud iam service-accounts create tag-checker
gcloud run deploy tracking-tag-checker --source . --region us-central1 --cpu 2 --memory 2Gi --max-instances 1 --timeout 120 --allow-unauthenticated --service-account tag-checker@YOUR_PROJECT_ID.iam.gserviceaccount.com
```

At about 30 seconds a check on 2 CPUs, 90 checks a day uses roughly 162,000 of the 180,000 free CPU-seconds a month ([pricing](https://cloud.google.com/run/pricing)). Image storage, builds and network traffic are billed separately. Set a budget alert.

## Email reports

Set `REPORT_WEBHOOK` to the address of a CRM workflow (for example a HighLevel "Inbound webhook" trigger). The form then appears under each report. The workflow gets `email`, `website`, `problems`, `report` (plain text), `marketing_ok` (`yes` or `no`) and `source`, and sends the email. Only send marketing when `marketing_ok` is `yes`. Without the setting, the form stays hidden.

Reports wait in memory for 30 minutes so they can be emailed, then they are dropped.

## Tests

```bash
npm test
```
