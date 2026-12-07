# SDK integration

The [Node.js](../sdks/node/README.md) and [Python](../sdks/python/README.md) quickstarts cover installation and the client API. This guide covers how an application hosts the SDK.

## Integrating from a plain Node.js daemon

The Node.js SDK has no dependencies and does not need Electron. A background process on macOS can pair, keep its grant in the login Keychain and listen with Node.js 22 or later alone.

Run the daemon as a LaunchAgent in the user's login session, not as a system LaunchDaemon: the login Keychain is unlocked there, and `open` reaches the user's default browser for consent.

### Credentials in the Keychain

Store the team enrollment token once from a terminal. `security` prompts for the value when `-w` comes last, so the token stays out of the shell history:

```bash
security add-generic-password -U -s gabriel-calendar -a enrollment-token -w
```

The daemon reads secrets with `security find-generic-password` and writes the consumer credential through `security -i`, which reads the command from standard input and keeps the secret out of the process list. Enrollment tokens and consumer credentials are base64url strings, so they need no quoting. The connection and consumer IDs are not secrets; keep them in a file next to the daemon's other state.

```js
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { CalendarClient, isRetryable } from "gabriel-calendar";

const run = promisify(execFile);
const keychainService = "gabriel-calendar";
const stateFile = join(homedir(), "Library/Application Support/your-daemon/calendar.json");
const baseUrl = "https://calendar.example.invalid";

async function readSecret(account) {
  try {
    const { stdout } = await run("security", ["find-generic-password", "-s", keychainService, "-a", account, "-w"]);
    return stdout.trimEnd();
  } catch {
    return undefined;
  }
}

function writeSecret(account, secret) {
  return new Promise((resolve, reject) => {
    const child = execFile("security", ["-i"], error => (error ? reject(error) : resolve()));
    child.stdin.end(`add-generic-password -U -s ${keychainService} -a ${account} -w ${secret}\n`);
  });
}
```

### Pairing and resuming

On the first run the daemon pairs through the browser. `openBrowser` passes the consent URL to `open` as a single argument, without a shell. `saveGrant` stores the credential before `connect()` returns. Later runs attach to the saved grant without the browser.

```js
async function calendarClient() {
  const saved = JSON.parse(await readFile(stateFile, "utf8").catch(() => "null"));
  const credential = saved && (await readSecret(saved.consumerId));
  if (credential) {
    return new CalendarClient({ baseUrl, connectionId: saved.connectionId, consumerId: saved.consumerId,
      getCredential: () => credential });
  }
  return CalendarClient.connect({
    baseUrl,
    token: await readSecret("enrollment-token"),
    openBrowser: url => run("open", [url]).then(() => {}),
    saveGrant: async ({ connectionId, consumerId, credential }) => {
      await writeSecret(consumerId, credential);
      await mkdir(dirname(stateFile), { recursive: true });
      await writeFile(stateFile, JSON.stringify({ connectionId, consumerId }));
    },
  });
}
```

### Listening

Register handlers before `start()`. The listener reconnects by itself and reports `connection.reconnecting`. After `connection.gap`, query the current state with `events.list()` or `events.listInvitations()`: a gap with reason `cursor_expired` means the daemon was offline longer than the service keeps notifications, and the listener resumes after its handlers finish. `auth.required` stops the listener; the user must authorize again, for example through a command of the daemon that clears the saved grant and runs `connect()`.

```js
const calendar = await calendarClient();
calendar.on("invitation.received", handleInvitation);
calendar.on("connection.gap", () => reconcile(calendar));
calendar.on("auth.required", () => notifyUser("Calendar access needs to be authorized again"));

for (let attempt = 0; ; attempt++) {
  try {
    await calendar.start();
    break;
  } catch (error) {
    if (!isRetryable(error)) throw error;
    await new Promise(resolve => setTimeout(resolve, (error.retryAfter ?? Math.min(2 ** attempt, 30)) * 1000));
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void calendar.stop().finally(() => process.exit(0)));
}
```

`stop()` lets the current handler finish for up to ten seconds, and the next start continues from the last acknowledged notification. Make handler side effects idempotent with `notificationId`, because delivery is at least once across restarts.

### LaunchAgent

Save a property list such as `~/Library/LaunchAgents/com.example.your-daemon.plist` and load it with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.your-daemon.plist`. Use the absolute path of `node`, because launchd does not read the shell's `PATH`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.example.your-daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/Users/your-user/your-daemon/daemon.mjs</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
```
