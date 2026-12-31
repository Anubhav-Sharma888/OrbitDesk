# Gate 5 scheduled run with automation off

**Status on November 18, 2026:** Logging verified locally. Live execution evidence pending. The owner's scheduled Gmail read-only pilot was previously verified. Full Gate 5 acceptance remains open.

The pre-change checkout reproduced all three existing local Apps Script artifacts byte for byte. The live Version 5 snapshot still needs to be compared in Apps Script Project History. The rebuilt `dist/apps-script/Code.gs` differs from the prior local bundle only by the scheduled entry point logging wrapper. It logs `status`, `pages`, and `items` and returns the original result. The generated HTML and manifest have identical hashes before and after.

Local verification passed with `npm run typecheck`, `npm test -- --maxWorkers=1` (155 tests), and `npm run build`. The regression test exercised the production entry point with automation off, an authorized Gmail connection, and a seeded last-success timestamp. It checked the log, zero provider calls, and identical stored rows.

## Live verification

1. In WorkEnvoy, open **Settings → Preferences** and verify that **Enable calendar automation** is unchecked. This is the label for the setting that gates scheduled imports. Leave it off and avoid **Sync now** during the check.
2. In the private WorkEnvoy storage spreadsheet's first tab, locate the owner's Gmail row with `kind` = `sync_accounts`. Record `lastSuccessAt` from the `payload` JSON for that row and note the observation time. **Accounts → Last sync** shows the same value rounded to the minute.
3. In Apps Script, compare **Project History → Version 5** with the current editor code. If the rebuilt bundle differs from the deployed and editor copies only by the logging wrapper, replace **Editor → Code.gs** with `dist/apps-script/Code.gs` and save. If there are other bundle differences, apply the targeted edit below to the matching bundled function in the editor. Preserve `Index.html`, the manifest, script properties, OAuth grants, and Calendar settings.
4. In **Triggers**, check the existing `scheduledSync` trigger's deployment. If it runs **Head**, the saved script is sufficient. If it targets the active versioned deployment, use **Deploy → Manage deployments → Edit → New version → Deploy** on that same deployment. Keep the current deployment URL, access and execution identity. Confirm the existing trigger points to the updated code and retains its time-driven cadence. If its editable deployment selector still points to Version 5, select the updated deployment there. Keep one trigger.
5. Open [Apps Script Executions](https://script.google.com/home/projects/16gurcJgk7TdSw5d1G_HCpXbzNv62Nw0gOU5Q1HdqiOipLgQrLsu5QCFl/executions) and wait for the next natural run after the update. Open the `scheduledSync` row with type **Time Driven** and status **Completed**. Record its start time and time zone, deployment, and the log line `status=disabled pages=0 items=0`. Refresh the execution details if log delivery is delayed.
6. Reload the private Sheet and read `lastSuccessAt` again from the same row. Record both exact values and mark the check verified only when they are identical and the scheduled execution log matches.

### Targeted edit if the bundles differ

In `Code.gs`, replace only the opening line `  function scheduledSync(_e) {` inside the `OrbitDeskServer` bundle with the following lines. Retain everything below that line, starting with `let owner;`, and preserve the global `scheduledSync(argument)` wrapper at the end of the file.

```js
  function scheduledSync(_e) {
    const result = runScheduledSync();
    const { status, pages, items } = result;
    console.info(`status=${status} pages=${pages} items=${items}`);
    return result;
  }
  function runScheduledSync() {
```

| Evidence | Observation |
| --- | --- |
| Scheduled execution start and deployment | Pending |
| Execution log | Pending |
| Last successful sync before the run | Pending |
| Last successful sync after the run | Pending |

## Remaining full Gate 5 checks

Scheduled Calendar reconciliation previously stopped at a missing background permission. Fresh grant revocation, multi-account rotation, and budget behavior still require live evidence.
