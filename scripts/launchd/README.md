# Start Scout at login (optional)

Two launchd templates: `edu.scout.worker` runs `npm run worker`, `edu.scout.app` runs `npm run dev`. Nothing here is installed for you.

**Before you start**

- Set Docker Desktop to start at login. Until Postgres is up the worker exits, and launchd tries again every 60 seconds.
- Set Google Drive for Desktop to start at login. The worker checks for the folder every five minutes.
- Close any worker or dev server you started by hand, or the app will take the next free port.
- macOS can block background programs from `~/Downloads`, `~/Documents`, `~/Desktop` and Google Drive folders. If a log says `Operation not permitted`, move the repository to a folder such as `~/Scout`. For the Drive folder, allow `node` under System Settings → Privacy & Security → Files and Folders, or Full Disk Access.

**Install** (from the repository root; run again after moving the repository or updating Node)

```bash
mkdir -p ~/Library/LaunchAgents ~/Library/Logs/Scout
for n in worker app; do
  sed -e "s|__REPO__|$PWD|g" -e "s|__NODE_BIN__|$(dirname "$(command -v node)")|g" -e "s|__LOGS__|$HOME/Library/Logs/Scout|g" \
    scripts/launchd/edu.scout.$n.plist.template > ~/Library/LaunchAgents/edu.scout.$n.plist
  plutil -lint ~/Library/LaunchAgents/edu.scout.$n.plist
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/edu.scout.$n.plist
done
```

**Check**: `launchctl print gui/$(id -u)/edu.scout.worker | grep state`, and the logs in `~/Library/Logs/Scout`.

**Restart** after changing `.env.local`: `launchctl kickstart -k gui/$(id -u)/edu.scout.worker` (same for `edu.scout.app`).

**Remove**

```bash
for n in worker app; do
  launchctl bootout gui/$(id -u)/edu.scout.$n
  rm ~/Library/LaunchAgents/edu.scout.$n.plist
done
```

The laptop must be awake. While it sleeps nothing runs, requests wait, and the bot sees an old heartbeat.
