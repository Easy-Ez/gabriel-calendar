#!/usr/bin/env node
// Interactive demo: watch for meeting invitations and reply to them from the terminal.
//
//   GABRIEL_BASE_URL=https://... GABRIEL_ENROLLMENT_TOKEN=... npm run demo:invitations
//
// Flags: --reset      forget the saved grant and authorize again
//        --no-browser print the consent URL without opening a browser
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { clearLine, createInterface, cursorTo } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { CalendarClient, CalendarError } from "gabriel-calendar";

const run = promisify(execFile);
const flags = new Set(process.argv.slice(2));
const env = process.env;

const RSVP = { a: "accepted", t: "tentative", d: "declined" };
const LABEL = { accepted: "接受", tentative: "暂定", declined: "拒绝", needsAction: "待回应" };
const ERROR_HINT = {
  VERSION_CONFLICT: "会议刚被修改过，输入 l 刷新后重试",
  NOT_FOUND: "会议已被取消或删除",
  SYNC_PENDING: "首次同步尚未完成，请稍后再试",
  AUTH_REQUIRED: "授权已失效，请加 --reset 重新运行",
  INVALID_ARGUMENT: "该会议无法直接回应（周期性会议需要对具体某一次回应）",
  OUTCOME_UNKNOWN: "Google 未确认结果，输入 l 查看最新状态",
  NETWORK_ERROR: "网络错误，请重试",
};

// ---- terminal output -------------------------------------------------------

const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
let prompting = false;

function say(text = "") {
  if (process.stdout.isTTY) {
    clearLine(process.stdout, 0);
    cursorTo(process.stdout, 0);
  }
  console.log(text);
  if (prompting && process.stdout.isTTY) rl.prompt(true);
}

// Calendar text comes from other people: strip control characters before printing.
const clean = (value, fallback) =>
  (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 200) : "") || fallback;

const timeOnly = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const dayAndTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
});

function when({ start, end }) {
  if (!start) return "时间未知";
  if ("date" in start) return `${start.date} 全天`;
  const from = dayAndTime.format(new Date(start.dateTime));
  return end && "dateTime" in end ? `${from} – ${timeOnly.format(new Date(end.dateTime))}` : from;
}

function card(event, index) {
  const lines = [
    `  [${index}] ${clean(event.title, "（无标题）")}`,
    `      时间  ${when(event)}`,
  ];
  if (event.location) lines.push(`      地点  ${clean(event.location, "")}`);
  lines.push(`      状态  ${LABEL[event.myResponse] ?? "未知"}`);
  return lines.join("\n");
}

const describe = error => {
  const code = error instanceof CalendarError ? error.code : "UNKNOWN";
  return `${ERROR_HINT[code] ?? "请求失败"} (${code})`;
};

// ---- grant storage (macOS Keychain) ----------------------------------------

const baseUrl = env.GABRIEL_BASE_URL;
if (!baseUrl) {
  console.error("请先设置 GABRIEL_BASE_URL（Gabriel Calendar 服务地址）。");
  process.exit(1);
}
let account;
try {
  account = new URL(baseUrl).host;
} catch {
  console.error("GABRIEL_BASE_URL 不是合法的 URL。");
  process.exit(1);
}
const KEYCHAIN_SERVICE = "gabriel-calendar-demo";
const keychain = process.platform === "darwin";
const grantShape = /^[a-f0-9-]{36}:[a-f0-9-]{36}:[A-Za-z0-9_-]{43}$/;

async function loadGrant() {
  if (!keychain) return undefined;
  try {
    const { stdout } = await run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
    const value = stdout.trim();
    if (!grantShape.test(value)) return undefined;
    const [connectionId, consumerId, credential] = value.split(":");
    return { connectionId, consumerId, credential };
  } catch {
    return undefined;
  }
}

async function saveGrant({ connectionId, consumerId, credential }) {
  const value = `${connectionId}:${consumerId}:${credential}`;
  if (!keychain || !grantShape.test(value) || !/^[A-Za-z0-9.:[\]-]+$/.test(account)) return false;
  try {
    // Feed the command over stdin so the credential never appears in a process argument list.
    const child = spawn("security", ["-i"], { stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(`add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w ${value}\n`);
    await once(child, "close");
    return (await loadGrant())?.credential === credential;
  } catch {
    return false;
  }
}

async function forgetGrant() {
  if (!keychain) return;
  await run("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account]).catch(() => {});
}

// ---- connect ---------------------------------------------------------------

async function connect() {
  if (flags.has("--reset")) await forgetGrant();

  const fromEnv = env.GABRIEL_CONNECTION_ID && env.GABRIEL_CONSUMER_ID && env.GABRIEL_CONSUMER_CREDENTIAL
    ? { connectionId: env.GABRIEL_CONNECTION_ID, consumerId: env.GABRIEL_CONSUMER_ID, credential: env.GABRIEL_CONSUMER_CREDENTIAL }
    : undefined;
  const grant = fromEnv ?? await loadGrant();
  if (grant) {
    console.log(fromEnv ? "使用环境变量中的授权。" : "使用钥匙串中保存的授权（--reset 可重新授权）。");
    return new CalendarClient({
      baseUrl, connectionId: grant.connectionId, consumerId: grant.consumerId, getCredential: () => grant.credential,
    });
  }

  const token = env.GABRIEL_ENROLLMENT_TOKEN;
  if (!token) {
    console.error("首次连接需要设置 GABRIEL_ENROLLMENT_TOKEN（团队接入码）。");
    process.exit(1);
  }
  console.log("正在发起 Google 授权，请在浏览器中选择账号并允许访问日历…");
  return CalendarClient.connect({
    baseUrl,
    token,
    openBrowser: flags.has("--no-browser") ? url => console.log(`请在浏览器中打开：\n${url}`) : undefined,
    saveGrant: async granted => {
      console.log(await saveGrant(granted)
        ? "授权成功，已保存到 macOS 钥匙串，下次运行无需重新授权。"
        : "授权成功（未能保存授权，下次运行需要重新授权）。");
    },
  });
}

// ---- inbox -----------------------------------------------------------------

/** Invitations still waiting for a reply, oldest first. Keyed by eventId. */
const inbox = new Map();

function track(event) {
  if (event.status !== "cancelled" && (event.myResponse ?? "needsAction") === "needsAction") {
    inbox.delete(event.ref.eventId);
    inbox.set(event.ref.eventId, event);
    return true;
  }
  inbox.delete(event.ref.eventId);
  return false;
}

const SHOWN_LIMIT = 10;
const instant = time => (time ? Date.parse(time.dateTime ?? time.date) : NaN);
/** The numbered list as last printed, so a number keeps pointing at the same invitation. */
let shown = [];
/** The invitation that arrived most recently; a bare a/t/d replies to it. */
let latestId;

function showInbox() {
  const now = Date.now();
  const upcoming = [...inbox.values()]
    .filter(event => (instant(event.end) || instant(event.start)) >= now)
    .sort((left, right) => instant(left.start) - instant(right.start));
  shown = upcoming.slice(0, SHOWN_LIMIT);
  const hidden = inbox.size - shown.length;
  if (!shown.length) {
    say(`没有即将开始的待回应邀请${hidden ? `（另有 ${hidden} 条已过期的未显示）` : ""}。等别人给你发会议邀请吧。`);
    return;
  }
  say(`即将开始的待回应邀请（显示 ${shown.length} 条${hidden ? `，另有 ${hidden} 条更晚或已过期的未显示` : ""}）：`);
  shown.forEach((event, i) => say(card(event, i + 1)));
  say("回应：a 接受 / t 暂定 / d 拒绝 + 序号（如 a 2）。");
}

async function refresh(client) {
  const events = [];
  let pageCursor;
  do {
    const page = await client.events.listInvitations({ pageCursor, limit: 100 });
    events.push(...page.events);
    pageCursor = page.nextPageCursor;
  } while (pageCursor && events.length < 2000);
  inbox.clear();
  events.forEach(track);
}

async function firstRefresh(client) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      return await refresh(client);
    } catch (error) {
      if (!(error instanceof CalendarError) || error.code !== "SYNC_PENDING") throw error;
      if (attempt === 0) console.log("首次同步进行中，稍等…");
      await delay(3000);
    }
  }
  throw new CalendarError("SYNC_PENDING");
}

async function reply(client, status, position) {
  const picked = position === undefined ? inbox.get(latestId) : shown[position - 1];
  if (!picked) {
    return say(position === undefined ? "还没有新收到的邀请，请带上列表里的序号（如 a 2）。"
      : shown.length ? `序号超出范围（1–${shown.length}）。` : "列表为空，输入 l 重新拉取。");
  }
  const event = inbox.get(picked.ref.eventId);
  if (!event) return say("这条邀请已经回应过或已取消，输入 l 刷新列表。");
  const title = clean(event.title, "（无标题）");
  say(`正在回应「${title}」→ ${LABEL[status]} …`);
  try {
    const updated = await client.events.rsvp(event.ref, status, { ifMatch: event.version });
    track(updated);
    say(`✅ 已${LABEL[status]}「${title}」，Google 确认的状态：${LABEL[updated.myResponse] ?? updated.myResponse}`);
  } catch (error) {
    say(`❌ 回应失败：${describe(error)}`);
  }
}

// ---- main ------------------------------------------------------------------

const HELP = [
  "命令：",
  "  l          重新拉取待回应的邀请",
  "  a [序号]   接受        t [序号]   暂定        d [序号]   拒绝（不带序号 = 刚收到的那条）",
  "  h          帮助        q          退出",
].join("\n");

const stamp = () => timeOnly.format(new Date());
let client;
try {
  client = await connect();
} catch (error) {
  console.error(`连接失败：${describe(error)}`);
  process.exit(1);
}

client.on("invitation.received", ({ event }) => {
  const pending = track(event);
  say(`\n📨 ${stamp()} 收到新的会议邀请`);
  say(card(event, "新"));
  if (pending) {
    latestId = event.ref.eventId;
    say("回应：a 接受 / t 暂定 / d 拒绝");
  }
});
client.on("event.updated", ({ event, changedFields }) => {
  if (inbox.has(event.ref.eventId)) track(event);
  say(`\n✏️  ${stamp()} 会议有更新「${clean(event.title, "（无标题）")}」（${changedFields.join(", ")}）→ ${when(event)}`);
});
client.on("event.cancelled", ({ event }) => {
  const known = inbox.get(event.ref.eventId);
  inbox.delete(event.ref.eventId);
  say(`\n🚫 ${stamp()} 会议已取消「${clean(event.title ?? known?.title, "（无标题）")}」`);
});
client.on("event.rsvp_changed", ({ event }) => {
  track(event);
  say(`\n🔁 ${stamp()} 回应状态变更「${clean(event.title, "（无标题）")}」→ ${LABEL[event.myResponse] ?? "未知"}`);
});
client.on("event.created", ({ event }) => {
  say(`\n🆕 ${stamp()} 日历新增会议「${clean(event.title, "（无标题）")}」${when(event)}`);
});
client.on("connection.reconnecting", ({ attempt, code }) => say(`… 连接中断（${code}），第 ${attempt} 次重连`));
client.on("connection.gap", () => say("⚠️  错过了部分通知，输入 l 重新拉取。"));
client.on("auth.required", () => say("⚠️  授权已失效，请退出后加 --reset 重新运行。"));
client.on("connection.error", ({ error }) => say(`⚠️  连接出错：${describe(error)}`));

try {
  await client.start();
  await firstRefresh(client);
} catch (error) {
  console.error(`启动失败：${describe(error)}`);
  await client.stop({ drainMs: 0 });
  process.exit(1);
}

console.log("\n已连接，正在实时监听会议邀请。");
showInbox();
console.log(HELP);

let busy = Promise.resolve();
let closing = false;
async function quit() {
  if (closing) return;
  closing = true;
  prompting = false;
  rl.close();
  await client.stop();
  console.log("\n已停止监听。");
  process.exit(0);
}

rl.on("line", line => {
  const [command = "", arg] = line.trim().toLowerCase().split(/\s+/);
  busy = busy.then(async () => {
    if (closing) return;
    if (command === "q") return quit();
    if (command === "l") {
      try {
        await refresh(client);
        showInbox();
      } catch (error) {
        say(`❌ 拉取失败：${describe(error)}`);
      }
    } else if (RSVP[command]) {
      const position = arg === undefined ? undefined : Number(arg);
      if (position !== undefined && !(Number.isInteger(position) && position >= 1)) say("序号应为正整数，例如 a 2。");
      else await reply(client, RSVP[command], position);
    } else if (command) {
      say(HELP);
    }
    if (!closing) rl.prompt();
  });
});
rl.on("SIGINT", quit);
rl.on("close", () => busy.then(quit));
prompting = true;
rl.prompt();
