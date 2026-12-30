# Independent watchdog

WebInsight's own downtime alerts run inside the WebInsight server. If WebInsight,
its server or its database goes down, those alerts stop too. The watchdog covers
that gap. It runs on **GitHub Actions**, outside our server, and emails the team
the list of every monitored site that is **down or degraded**.

## How it works

1. **Every 10 minutes** GitHub runs `scripts/watchdog.mjs`
   (`.github/workflows/watchdog.yml`).
2. It calls WebInsight's read-only `GET /api/watchdog/snapshot`.
   - **WebInsight up:** the watchdog saves the site list
     (kept in the GitHub Actions cache) and sends nothing. WebInsight's own
     monitor keeps doing the alerting as usual.
   - **WebInsight down** (no response, proxy 502/504, database unreachable,
     checked 3 times, 20 s apart): the watchdog checks every site from the
     last saved list itself and emails the team.
   - **Monitor stalled:** WebInsight is up but its monitor has not checked any
     site for 20 minutes. The watchdog steps in the same way.
3. Sites are checked with the same rules as the in-app monitor:
   - 🟢 **up:** HTTP 200–399
   - 🟠 **degraded:** HTTP 4xx, HTTPS broken but plain HTTP works, or slower
     than 8 s
   - 🔴 **down:** no response or HTTP 5xx. A down result is re-checked once
     before it is reported.
4. **Emails:**
   - one when the problem starts
   - one when the list of failing sites changes
   - a reminder every 6 hours
   - one "back up" email when WebInsight recovers

**Who gets watchdog emails:** only the addresses in the GitHub secret
`WATCHDOG_RECIPIENTS`. The alert recipients, CC and instant-alert address in
WebInsight Settings are **not** emailed by the watchdog. They keep getting
WebInsight's own alerts while it is up. To change who the watchdog emails, update
the `WATCHDOG_RECIPIENTS` secret. GitHub never shows a secret's current value, so
enter the full list each time.

The site list comes from WebInsight's Server Inventory. A site added while
WebInsight is down is picked up once it is back.

## One-time setup

### 1. Server (`.env` on the WebInsight server)

```
WATCHDOG_SECRET="<long random string, different from CRON_SECRET>"
```

Generate one with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Then restart the app (`pm2 reload uat-webinsight`).

### 2. GitHub (repository, then Settings → Secrets and variables → Actions)

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `WATCHDOG_APP_URL` | WebInsight public URL, e.g. `https://webinsight.atlasskilltech.app` |
| Secret | `WATCHDOG_SECRET` | Same value as on the server |
| Secret | `SMTP_USER` | **Recommended way to send:** the Gmail / Google Workspace mailbox to send from, e.g. `alerts@atlasuniversity.edu.in` |
| Secret | `SMTP_PASS` | That mailbox's **Google app password**, 16 characters. Spaces are ignored. |
| Variable | `SMTP_HOST` / `SMTP_PORT` | Optional, default `smtp.gmail.com` / `465` |
| Secret | `EMAIL_API_KEY` / `EMAIL_FROM` / `EMAIL_PROVIDER` | Only if you send through Resend or SendGrid instead of SMTP. These are ignored when `SMTP_USER` and `SMTP_PASS` are set. |
| Secret | `WATCHDOG_RECIPIENTS` | **Required.** The only addresses the watchdog emails, comma separated |
| Variable | `WATCHDOG_SITES` | Optional: extra or fallback hosts, comma separated |
| Variable | `WATCHDOG_SLOW_MS` | Optional: slow threshold in ms (default `8000`, `0` = off) |
| Variable | `WATCHDOG_STALE_MINUTES` | Optional (default `20`) |
| Variable | `WATCHDOG_REMINDER_HOURS` | Optional (default `6`) |
| Variable | `WATCHDOG_EMAIL_FROM_NAME` | Optional (default `Atlas Web Insight Watchdog`) |

### 3. Test it

Go to **Actions → WebInsight watchdog → Run workflow** and run these modes in order:

1. `normal`. This saves the first snapshot. The run should be green.
2. `test-email`. The team should receive a test email.
3. `dry-run`. This checks the sites and prints any email in the log instead of
   sending it.

Scheduled runs only start once this workflow is on the repository's **default
branch** (`staging`).

## Fast alerts (within 2 minutes): run it on a server

GitHub can't run a schedule more often than every 5 minutes and often starts
scheduled runs late, so on GitHub an alert takes about 10–20 minutes. For alerts
within about **2 minutes**, run the same script under **pm2** on a separate,
always-on server, checking every **30 seconds**.

**How fast:** at most 30 s until the next check, about 5–21 s to confirm
WebInsight is down, and up to about 27 s to check the sites. That is under
about 80 s in the slowest case. In testing, a stopped WebInsight produced the
DOWN email in 20 s.

**The server must not be the WebInsight server**, or hosted with it on the same
machine, otherwise it goes down too. Any small always-on Linux machine with
Node.js 18+ and outbound internet works, for example a small AWS instance in a
different account or region, or another existing server.

### Install (on the watchdog server)

1. Install Node.js 18+ and pm2, if they aren't installed already:

   ```bash
   sudo npm install -g pm2
   ```

2. Create a folder and download the script (one file, no dependencies):

   ```bash
   mkdir -p /home/ubuntu/webinsight-watchdog && cd /home/ubuntu/webinsight-watchdog
   ```

   Copy `scripts/watchdog.mjs` and `scripts/watchdog.env.example` from this
   repository into that folder (with `scp`, or `git clone` the repository and
   copy them). Then:

   ```bash
   cp watchdog.env.example watchdog.env && chmod 600 watchdog.env && nano watchdog.env
   ```

   Fill in `WATCHDOG_SECRET`, `WATCHDOG_RECIPIENTS`, `SMTP_USER` and `SMTP_PASS`.
   These are the same values as in GitHub.

3. Check that email works:

   ```bash
   node watchdog.mjs --env-file watchdog.env --test-email
   ```

4. Check one real run (it should say `WebInsight is up; saved N site(s)`):

   ```bash
   node watchdog.mjs --env-file watchdog.env
   ```

5. Start it under pm2, checking every 30 seconds, and keep it running after a
   reboot:

   ```bash
   pm2 start watchdog.mjs --name webinsight-watchdog -- --env-file /home/ubuntu/webinsight-watchdog/watchdog.env --loop 30
   ```

   ```bash
   pm2 save && pm2 startup
   ```

   `pm2 startup` prints one `sudo ...` command. Run it.

6. Watch the log (`Ctrl+C` to leave):

   ```bash
   pm2 logs webinsight-watchdog
   ```

7. Turn off the GitHub schedule so it doesn't send duplicate emails. In
   GitHub, add the repository **variable** `WATCHDOG_GITHUB_SCHEDULE` with value
   `off`. Manual **Run workflow** runs still work.

### Updating the script later

Copy the new `watchdog.mjs` over the old one, then run:

```bash
pm2 restart webinsight-watchdog
```

## Why SMTP (Gmail) instead of SendGrid

GitHub runs each job on a machine with a different IP address. If the SendGrid
account has **IP Access Management** turned on, it rejects those requests with
`The requestor's IP Address is not whitelisted`. Gmail SMTP with an app password
works from any IP address, costs nothing, and its daily limits (about 500
recipients a day for Gmail, 2,000 for Workspace) are far above what the watchdog
sends.

### Creating the Google app password

1. Sign in to the mailbox you want to send from, for example a shared alerts
   mailbox.
2. Open <https://myaccount.google.com/security> and turn on **2-Step
   Verification**. App passwords need it.
3. Open <https://myaccount.google.com/apppasswords>, enter a name such as
   `WebInsight watchdog`, and click **Create**.
4. Copy the 16-character password into the GitHub secret `SMTP_PASS`, and the
   mailbox address into `SMTP_USER`.

If the app passwords page says the setting is not available, your Google
Workspace admin needs to allow 2-Step Verification for that account.

## Notes

- **GitHub Actions minutes:** each run takes about 1 minute, so about
  4,300 minutes a month at every 10 minutes. If that is too many for the
  plan, change the cron in the workflow to `*/15`.
- GitHub can start scheduled runs a few minutes late. Expect an alert roughly
  10–20 minutes after an outage.
- The checks run from GitHub's servers, which are outside India. A site that
  blocks foreign or data-centre traffic may show as down here even though
  users can reach it. Leave such hosts out, or expect those false alarms.
- A red watchdog run (wrong secret or URL, email provider error) sends GitHub's
  own "workflow failed" notification. It never sends a false "WebInsight is
  down" email.
