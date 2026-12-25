# Kuon Trusted Feed

Zero-dependency Node 22+ pipeline that builds verified current-affairs MCQ packs from official government sources (`pib.gov.in`, `dipr.jk.gov.in`, `jkssb.nic.in`, `rbi.org.in`).

## Required GitHub Secrets / Variables (Owner Step B)
- Secret: `GEMINI_API_KEY`
- Optional Variable: `GEMINI_MODEL` (defaults to `gemini-3.8-flash`; check Google AI Studio docs & free-tier RPD limits before changing)
- Optional Variable: `VERIFIER_MODEL` (defaults to `GEMINI_MODEL`)

## Local Verification
```bash
node --test test/pipeline.test.mjs
```

## Retraction
Add any bad question ID to `retracted.json` (array of strings). The app hides retracted IDs and removes their review cards on next sync.
