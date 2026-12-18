# Stonebridge Scheduler (GitHub Pages)

A browser-only scheduling board. Each scheduler opens the shared schedule CSV **in their own browser tab**;
the CSV is never uploaded to GitHub or saved to disk. Only edits, written as ID numbers and times, are stored in this repo.

## What gets stored in GitHub
Each edit is one small file in `changes/`, for example:
```json
{ "v": 1, "changeId": "fc9b4f5cc118e9b4", "ts": "2026-12-18T21:03:16.880Z", "by": "becca-o",
  "baseline": "df6049832598", "action": "assign", "shiftId": 221, "caregiverId": 5 }
```
Actions include `assign`, `unassign`, `reschedule` (new start and end), `cancel` (for unstaffed shifts only), and `restore`.
The app rejects any change containing other fields, so names, addresses, phone numbers, and notes are never written.
Git history provides the audit trail, showing who changed what and when.

## IDs
IDs are generated from the team baseline CSV, so everyone sees the same numbers:
- **Shift IDs** 1–2222 follow the CSV row order.
- **Client IDs** (C1–C240) and **Caregiver IDs** (CG1–CG73) follow alphabetical name order.

`config.json` contains the CSV's SHA-256 fingerprint (`baselineHash`). If someone uploads a different file,
team edits are hidden and editing is disabled, which prevents IDs from being applied to the wrong shifts.

## One-time setup (admin)
1. Create a repository (private is recommended; see below) and upload these files. **Do not commit any CSV.** `.gitignore` blocks them.
2. Settings → Pages → Deploy from branch → `main` / root.
3. `owner` and `repo` in `config.json` are detected automatically from a `*.github.io` URL. Fill them in only if you use a custom domain.
4. `baselineHash` is already set for the Dec 18 export. To start over with a new export, clear it, upload the new CSV in the app, and click **Set as team baseline**. Then delete the old files in `changes/`.

## Each scheduler
1. Create a fine-grained personal access token. Under **Repository access**, select only this repo. Under **Permissions**, set **Contents** to **Read and write**. Choose a short expiration.
2. Open the Pages site, upload the team CSV, and click **Connect GitHub** to paste the token. The token stays in that browser tab only.
3. Click any shift to reassign it, unassign it, change its time, or cancel it if it is unstaffed. The app syncs every 60 seconds; click **Sync** to update immediately.

## Privacy notes
- A **public** repo makes the change log visible to anyone. Although it contains no names, shift times plus ID numbers are still schedule data. Use a **private** repo. GitHub Pages from a private repo requires a paid plan (Team or Enterprise); the site itself may still be publicly reachable, but it contains only code.
- Get sign-off from your compliance or IT contact before using this with real client data.
- Caregivers must already appear in the baseline CSV. Adding a new caregiver requires a new baseline.
