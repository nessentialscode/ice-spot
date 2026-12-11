# Ice Spot and TallyPrime on Windows

The connector exports a single INR company's accounting data. It never posts vouchers into Tally. Only active Ice Spot Super Admin users can view the synced books. Anyone with that role can see all synced ledgers and narrations.

## Website administrator

1. Apply the tally_accounts and scoped_tally_sync migrations to the Ice Spot database with the owner's approval.
2. Configure the website server with NEXT_PUBLIC_SUPABASE_URL and its existing authentication settings. Set TALLY_COMPANY to the exact open company name. Generate a unique TALLY_SYNC_TOKEN with a password manager using at least 32 random bytes encoded as hex. Register the SHA-256 digest of the UTF-8 token as token_hash (bytea) for that company in tally_private.connectors. Repeat registration when rotating the token. Keep the token out of source control and chat.
3. Deploy the application and open Super Admin → Tally Accounts. Expect a waiting message before the first upload. A setup error means the migration or server settings need attention.

## Accountant's computer

1. Open the correct company in TallyPrime. Enable its HTTP server on port 9000 under connectivity settings. Keep access local and block inbound network access to that port. The connector uses the local XML export interface documented at https://help.tallysolutions.com/xml-integration/.
2. Copy scripts/Sync-Tally.ps1 to a private folder on the Tally PC. Open Windows PowerShell in that folder and run the first command below. Enter the trusted HTTPS website origin without a path, exact company name and the connector token. Never copy the Supabase service key to the Tally PC. Windows protects the saved token for this user on this computer.
3. Run the second command for the current month. Compare a known sale, a receipt, their debit and credit entries and the opening and closing balances with Tally before scheduling. To refresh the last 12 months including this month use the third command.

```powershell
.\Sync-Tally.ps1 -Setup
.\Sync-Tally.ps1
.\Sync-Tally.ps1 -Months 12
```

For automatic updates use Windows Task Scheduler under the same Windows user while logged in. Run powershell.exe with arguments `-NoProfile -NonInteractive -File "C:\IceSpot\Sync-Tally.ps1" -Months 2` using the actual script path. Repeat every 15 minutes, disallow overlapping runs and keep Tally open. Review task failures and the portal's last sync time. Refresh in the portal rereads the stored month. It cannot start Tally remotely.

## Scope and recovery

Each successful upload replaces that month's copy. It does not archive earlier versions. Re-export older edited months using `-Month 2026-04-01` or a longer range. Cancelled and optional vouchers are skipped. The first version supports INR amounts with at most two decimal places, balanced ledger postings and up to 4 MB of JSON per month. Non-accounting vouchers without ledger lines, unsupported amount formats or incomplete exports can block a month. Review any export error and rerun. A successful sync alone does not guarantee complete books. Check counts against Tally. Rotate the website token and repeat setup to replace a lost connector credential.
