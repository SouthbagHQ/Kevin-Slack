import { WebClient, type ChatPostMessageArguments } from "@slack/web-api";
import WebSocket from "ws";
import { createLogger, preview, timer } from "./logger.js";
import { describeMessageType, historyMessageType, isIgnoredMessage } from "./message-rules.js";
import { formatOutgoing } from "./outgoing.js";

export type SlackMessage = {
  channel: string;
  ts: string;
  text?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  thread_ts?: string;
  hidden?: boolean;
  is_ephemeral?: boolean;
  pinned_to?: string[];
  files?: SlackImage[];
  attachments?: { image_url?: string; thumb_url?: string; title?: string }[];
  blocks?: unknown[];
};

type SlackImage = {
  id?: string;
  name?: string;
  title?: string;
  mimetype?: string;
  url_private?: string;
  thumb_480?: string;
  thumb_720?: string;
  thumb_800?: string;
  thumb_1024?: string;
};

export type ViewedImage = { id: string; name?: string; url: string };
type ImageSource = { id: string; name?: string; url?: string; fileId?: string };

const log = createLogger("slack");
const gatewayLog = log.child("gateway");
const PIN_CACHE_MS = 60_000;
const CHANNEL_CACHE_MS = 60_000;
const USER_CACHE_MS = 5 * 60_000;

// Slack profile text is optional and user-controlled. Keep only a short, single-line value.
const profilePronouns = (value: unknown) => {
  if (typeof value !== "string" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
  const text = value.trim();
  return text && text.length <= 100 ? text : undefined;
};
/** Without a reply (Slack answers every ping with a pong) for this long, the socket is presumed dead. */
const GATEWAY_SILENCE_MS = 100_000;
const MAX_RECONNECT_DELAY_MS = 60_000;

/** A promise cache that forgets failures and stale entries, so a blip is never remembered. */
class Expiring<T> {
  private entries = new Map<string, { at: number; value: Promise<T> }>();

  constructor(private ttlMs: number, private maxEntries = 1_000) {}

  get(key: string, load: () => Promise<T>) {
    const cached = this.entries.get(key);
    if (cached && Date.now() - cached.at < this.ttlMs) return cached.value;
    const value = load();
    this.entries.set(key, { at: Date.now(), value });
    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    return value;
  }

  delete(key: string) {
    this.entries.delete(key);
  }
}
const apiLog = log.child("api");

/** Identifying fields of a message, safe to log without its text. */
export const messageRef = (message: SlackMessage) => ({
  channel: message.channel,
  ts: message.ts,
  thread: message.thread_ts,
  user: message.user ?? message.bot_id,
  subtype: message.subtype,
  chars: message.text?.length ?? 0,
});

export class Slack {
  readonly web: WebClient;
  private names = new Expiring<string>(60 * 60_000, 5_000);
  private channels = new Expiring<Awaited<ReturnType<WebClient["conversations"]["info"]>>["channel"]>(CHANNEL_CACHE_MS);
  private users = new Expiring<Awaited<ReturnType<WebClient["users"]["info"]>>["user"]>(USER_CACHE_MS);
  private pronouns = new Expiring<string | undefined>(USER_CACHE_MS);
  private reconnectFailures = 0;
  private lastGatewayMessage = 0;
  private images = new Map<string, ImageSource>();
  private pins = new Map<string, { at: number; timestamps: Promise<Set<string>> }>();
  private profileLabels?: Promise<Map<string, string>>;
  private socket?: WebSocket;
  private ping?: NodeJS.Timeout;
  private reconnect?: NodeJS.Timeout;
  private outgoingId = 0;
  private gateway?: string;
  private stopped = false;
  private connections = 0;
  private events = 0;
  private handler?: (message: SlackMessage) => Promise<void>;
  private eventHandlers: ((event: Record<string, unknown>) => void)[] = [];
  private workspaceUrl?: string;
  private userGroupWrites: Promise<void> = Promise.resolve();
  /** User groups Kevin may genuinely notify, by the channel He may notify them in. */
  private groupPings = new Map<string, Set<string>>();

  constructor(private token: string, private cookie: string, private cookieS?: string) {
    // The default policy retries for about thirty minutes with no timeout, which would stall a turn; fail fast instead.
    this.web = new WebClient(token, {
      headers: { Cookie: this.cookieHeader() },
      timeout: 20_000,
      retryConfig: { retries: 3, factor: 2, minTimeout: 500, maxTimeout: 5_000, randomize: true },
    });
    log.debug("Slack client created", { hasSessionCookie: Boolean(cookieS) });
  }

  async identity() {
    const result = await apiLog.track("auth.test", () => this.web.auth.test());
    if (!result.user_id) throw new Error("Slack auth.test returned no user_id");
    log.info("Slack identity resolved", { userId: result.user_id, team: result.team, teamId: result.team_id, url: result.url });
    this.workspaceUrl = result.url;
    return { userId: result.user_id, team: result.team };
  }

  onMessage(handler: (message: SlackMessage) => Promise<void>) {
    this.handler = handler;
  }

  /** Every gateway event, messages included, before message handling; huddles and Kevin's channel listen here. */
  onEvent(handler: (event: Record<string, unknown>) => void) {
    this.eventHandlers.push(handler);
  }

  /**
   * Calls a Slack web-client API the way the desktop client does: a form post
   * to the workspace host with the session cookie. Huddle methods only answer
   * this way. Returns the parsed body, ok or not.
   */
  async clientApi(method: string, fields: Record<string, string>, timeoutMs = 15_000) {
    if (!this.workspaceUrl) throw new Error("Slack identity is not resolved yet");
    const elapsed = timer();
    const form = new FormData();
    for (const [key, value] of Object.entries({ token: this.token, _x_mode: "online", _x_sonic: "true", _x_app_name: "client", ...fields })) form.set(key, value);
    const response = await fetch(new URL(`/api/${method}`, this.workspaceUrl), {
      method: "POST",
      headers: { Cookie: this.cookieHeader() },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      apiLog.warn(method, { status: response.status, ms: elapsed() });
      throw new Error(`${method} HTTP ${response.status}`);
    }
    const body = await response.json() as Record<string, unknown>;
    apiLog.debug(method, { ok: body.ok, error: body.error, ms: elapsed() });
    return body;
  }

  /** Raw recent messages, for fields the formatted history leaves out (huddle rooms). */
  async rawHistory(channel: string, limit = 30) {
    const result = await apiLog.track("conversations.history", () => this.web.conversations.history({ channel, limit: Math.min(limit, 100) }), { channel, limit, raw: true });
    return (result.messages ?? []) as Record<string, unknown>[];
  }

  /** A user's display name, falling back to their ID. */
  displayName(user?: string) {
    return this.name(user);
  }

  async start() {
    this.stopped = false;
    log.info("Starting Slack gateway listener");
    this.gateway ??= await this.gatewayUrl();
    await this.connect();
  }

  async stop() {
    this.stopped = true;
    log.info("Stopping Slack gateway listener", { connections: this.connections, events: this.events });
    clearInterval(this.ping);
    clearTimeout(this.reconnect);
    this.socket?.close();
  }

  async history(channel: string, limit = 20) {
    const result = await apiLog.track(
      "conversations.history",
      () => this.web.conversations.history({ channel, limit: Math.min(limit, 100) }),
      { channel, limit: Math.min(limit, 100) },
      (response) => ({ messages: response.messages?.length ?? 0 }),
    );
    return this.format((result.messages ?? []) as SlackMessage[], channel);
  }

  async replies(channel: string, ts: string, limit = 30) {
    const result = await apiLog.track(
      "conversations.replies",
      () => this.web.conversations.replies({ channel, ts, limit: Math.min(limit, 100) }),
      { channel, thread: ts, limit: Math.min(limit, 100) },
      (response) => ({ messages: response.messages?.length ?? 0 }),
    );
    return this.format((result.messages ?? []) as SlackMessage[], channel);
  }

  async search(query: string, count = 20) {
    const result = await apiLog.track(
      "search.messages",
      () => this.web.search.messages({ query, count: Math.min(count, 100), sort: "timestamp", sort_dir: "desc" }),
      { query: preview(query, 120), count: Math.min(count, 100) },
      (response) => ({ matches: response.messages?.matches?.length ?? 0, total: response.messages?.total }),
    );
    const all = result.messages?.matches ?? [];
    const matches = all.filter((message) => !isIgnoredMessage(message.text));
    if (matches.length !== all.length) log.debug("Filtered ignored messages from search results", { dropped: all.length - matches.length });
    return Promise.all(matches.map(async (message) => {
      const channel = message.channel?.id ?? message.channel?.name ?? "unknown";
      const images = this.imageReferences(message as SlackMessage, channel);
      const pronouns = message.user ? await this.userPronouns(message.user) : undefined;
      return {
        channel,
        ts: message.ts,
        user: message.user ? await this.name(message.user) : message.username,
        ...(pronouns ? { authorPronouns: pronouns } : {}),
        text: message.text,
        messageType: describeMessageType(message as SlackMessage),
        ...((message as SlackMessage).pinned_to?.includes(channel) ? { pinned: true } : {}),
        ...(images.length ? { images } : {}),
      };
    }));
  }

  /**
   * The current message as the model sees it. Only the fields Kevin uses are
   * kept: raw Slack events also carry the sender's whole profile, bot
   * profiles, team IDs, and client IDs, which cost tokens and say nothing.
   */
  modelMessage(message: SlackMessage) {
    const { pinned_to: pinnedTo } = message;
    const images = this.imageReferences(message, message.channel);
    const raw = message as SlackMessage & { username?: string };
    const plain = Object.fromEntries((["channel", "ts", "thread_ts", "user", "bot_id", "username", "text"] as const).filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]]));
    return {
      ...plain,
      messageType: describeMessageType(message),
      ...(pinnedTo?.includes(message.channel) ? { pinned: true } : {}),
      ...(images.length ? { images } : {}),
    };
  }

  hasImages(message: SlackMessage) {
    return this.imageReferences(message, message.channel).length > 0;
  }

  async viewImage(id: string): Promise<ViewedImage> {
    const elapsed = timer();
    const source = this.images.get(id);
    if (!source) {
      log.warn("Image lookup failed; unknown or expired ID", { image: id, tracked: this.images.size });
      throw new Error(`Unknown or expired image ID: ${id}`);
    }
    let url = source.url;
    if (!url && source.fileId) {
      const result = await apiLog.track("files.info", () => this.web.files.info({ file: source.fileId! }), { image: id, file: source.fileId });
      const file = result.file as SlackImage | undefined;
      url = file && this.imageUrl(file);
    }
    if (!url) throw new Error(`Image ${id} has no readable URL`);
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error(`Image ${id} does not use HTTPS`);
    if (parsed.hostname !== "slack.com" && !parsed.hostname.endsWith(".slack.com")) {
      log.info("Image passed through as an external URL", { image: id, host: parsed.hostname, ms: elapsed() });
      return { id, name: source.name, url };
    }
    const response = await fetch(url, { headers: { Authorization: `Bearer ${this.token}`, Cookie: this.cookieHeader() }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      log.warn("Slack image download failed", { image: id, host: parsed.hostname, status: response.status, ms: elapsed() });
      throw new Error(`Slack image download failed: ${response.status}`);
    }
    const size = Number(response.headers.get("content-length") ?? 0);
    if (size > 10_000_000) throw new Error(`Image ${id} exceeds 10 MB`);
    const mime = response.headers.get("content-type")?.split(";", 1)[0] ?? "";
    if (!new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]).has(mime)) {
      log.warn("Refused an unsupported image type", { image: id, mime: mime || "unknown" });
      throw new Error(`Unsupported image type: ${mime || "unknown"}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 10_000_000) throw new Error(`Image ${id} exceeds 10 MB`);
    log.info("Image loaded into context", { image: id, name: source.name, mime, bytes: bytes.length, ms: elapsed() });
    return { id, name: source.name, url: `data:${mime};base64,${bytes.toString("base64")}` };
  }

  /** conversations.info, cached for a minute; Kevin's own changes to a channel clear it. */
  private conversationInfo(channel: string, track = true) {
    return this.channels.get(channel, async () => {
      const call = () => this.web.conversations.info({ channel });
      const { channel: info } = track
        ? await apiLog.track("conversations.info", call, { channel }, (response) => ({ name: response.channel?.name, private: response.channel?.is_private, members: response.channel?.num_members }))
        : await call();
      return info;
    });
  }

  async channelInfo(channel: string) {
    return this.describeChannel(await this.conversationInfo(channel));
  }

  /**
   * Channel details when Kevin can see the channel, else just its ID. Kevin
   * can be invited to a huddle in a channel He is not in, so not seeing it is
   * expected there, not an error.
   */
  async channelInfoIfVisible(channel: string) {
    try {
      return this.describeChannel(await this.conversationInfo(channel, false));
    } catch (error) {
      log.debug("Channel not visible to Kevin", { channel, error: error instanceof Error ? error.message : String(error) });
      return { id: channel, visibleToKevin: false };
    }
  }

  private describeChannel(info?: Awaited<ReturnType<WebClient["conversations"]["info"]>>["channel"]) {
    return {
      id: info?.id,
      name: info?.name,
      topic: info?.topic?.value,
      description: info?.purpose?.value,
      purpose: info?.purpose?.value,
      private: info?.is_private,
      directMessage: info?.is_im,
      groupMessage: info?.is_mpim,
      members: info?.num_members,
    };
  }

  async channelManagers(channel: string) {
    const result = await apiLog.track(
      "admin.roles.entity.listAssignments",
      () => this.web.apiCall("admin.roles.entity.listAssignments", { entity_id: channel }) as unknown as Promise<{ role_assignments?: { users?: string[] }[] }>,
      { channel },
    );
    const managers = [...new Set((result.role_assignments ?? []).flatMap(({ users }) => users ?? []))];
    log.debug("Resolved channel managers", { channel, managers: managers.length });
    return managers;
  }

  /** users.info, cached for a few minutes and shared by profile lookups and author names. */
  private user(user: string, track = true) {
    return this.users.get(user, async () => {
      const call = () => this.web.users.info({ user });
      const { user: info } = track
        ? await apiLog.track("users.info", call, { user }, (response) => ({ name: response.user?.name, bot: response.user?.is_bot }))
        : await call();
      return info;
    });
  }

  async userInfo(user: string) {
    const info = await this.user(user);
    return {
      id: info?.id,
      username: info?.name,
      realName: info?.real_name,
      displayName: info?.profile?.display_name,
      title: info?.profile?.title,
      pronouns: await this.userPronouns(user),
      bot: info?.is_bot,
      deleted: info?.deleted,
      timezone: info?.tz,
    };
  }

  /** A user's self-described pronouns, if visible. Never guess from a name or message. */
  async userPronouns(user: string) {
    try {
      const info = await this.user(user, false).catch(() => undefined);
      if (info?.deleted || info?.is_bot || info?.is_app_user) return undefined;
      if (typeof info?.profile?.pronouns === "string") return profilePronouns(info.profile.pronouns);
      return await this.pronouns.get(user, async () => {
        const { profile } = await this.web.users.profile.get({ user });
        return profilePronouns(profile?.pronouns);
      });
    } catch {
      return undefined;
    }
  }

  /** The email on a Slack user's profile, when the workspace shares it. */
  async userEmail(user: string) {
    const info = await this.user(user);
    return typeof info?.profile?.email === "string" ? info.profile.email : undefined;
  }

  async members(channel: string, limit = 50) {
    const result = await apiLog.track(
      "conversations.members",
      () => this.web.conversations.members({ channel, limit: Math.min(limit, 100) }),
      { channel, limit: Math.min(limit, 100) },
      (response) => ({ members: response.members?.length ?? 0 }),
    );
    return Promise.all((result.members ?? []).map(async (id) => ({ id, name: await this.name(id) })));
  }

  async kick(channel: string, user: string) {
    await apiLog.track("conversations.kick", () => this.web.conversations.kick({ channel, user }), { channel, user });
    this.channels.delete(channel);
    log.info("Removed a member from a channel", { channel, user });
  }

  async setTopic(channel: string, topic: string) {
    await apiLog.track("conversations.setTopic", () => this.web.conversations.setTopic({ channel, topic }), { channel, chars: topic.length });
    this.channels.delete(channel);
    log.info("Channel topic changed", { channel, topic: preview(topic, 120) });
  }

  async setDescription(channel: string, description: string) {
    await apiLog.track("conversations.setPurpose", () => this.web.conversations.setPurpose({ channel, purpose: description }), { channel, chars: description.length });
    this.channels.delete(channel);
    log.info("Channel description changed", { channel, description: preview(description, 120) });
  }

  async ensureChannelAccess(channel: string) {
    const { channel: info } = await apiLog.track("conversations.info", () => this.web.conversations.info({ channel }), { channel });
    if (info?.is_member) return true;
    if (!info || info.is_private) {
      log.warn("Cannot join channel", { channel, reason: info ? "private" : "not-found" });
      return false;
    }
    await apiLog.track("conversations.join", () => this.web.conversations.join({ channel }), { channel });
    this.channels.delete(channel);
    log.info("Joined channel", { channel, name: info.name });
    return true;
  }

  /** Lets Kevin's messages in `channel` notify `usergroup`; everywhere else group mentions stay defused. */
  allowGroupPing(channel: string, usergroup: string) {
    const groups = this.groupPings.get(channel) ?? new Set<string>();
    groups.add(usergroup.toUpperCase());
    this.groupPings.set(channel, groups);
  }

  /** Every message Kevin writes goes through here, so formatOutgoing is the one place output is cleaned. */
  async post(channel: string, raw: string, threadTs?: string, broadcast = false) {
    const text = formatOutgoing(raw, this.groupPings.get(channel));
    if (!text) throw new Error("Message is empty after formatting; nothing was sent");
    return this.send(channel, text, threadTs, broadcast);
  }

  /** Machine-readable protocol text (HuddleFM commands) that formatting or the length cap would corrupt. */
  async postVerbatim(channel: string, text: string) {
    return this.send(channel, text);
  }

  private async send(channel: string, text: string, threadTs?: string, broadcast = false) {
    const result = await apiLog.track(
      "chat.postMessage",
      () => this.web.chat.postMessage({
        channel,
        text,
        ...(threadTs ? { thread_ts: threadTs, reply_broadcast: broadcast } : {}),
        unfurl_links: false,
        unfurl_media: false,
      } as ChatPostMessageArguments),
      { channel, thread: threadTs, broadcast: broadcast || undefined, chars: text.length },
      (response) => ({ ts: response.ts }),
    );
    log.info("Posted a message", { channel, thread: threadTs, ts: result.ts, chars: text.length, text: preview(text, 200) });
    return result;
  }

  async react(channel: string, ts: string, name: string) {
    await apiLog.track("reactions.add", () => this.web.reactions.add({ channel, timestamp: ts, name }), { channel, ts, emoji: name });
  }

  async openDm(user: string) {
    const result = await apiLog.track("conversations.open", () => this.web.conversations.open({ users: user }), { user }, (response) => ({ channel: response.channel?.id }));
    const channel = result.channel?.id;
    if (!channel) throw new Error(`Slack did not open a DM with ${user}`);
    return channel;
  }

  async userGroups(includeUsers = false) {
    const result = await apiLog.track(
      "usergroups.list",
      () => this.web.usergroups.list({ include_users: includeUsers, include_count: true }),
      { includeUsers },
      (response) => ({ groups: response.usergroups?.length ?? 0 }),
    );
    return (result.usergroups ?? []).map((group) => ({
      id: group.id,
      handle: group.handle,
      name: group.name,
      description: group.description || undefined,
      members: group.user_count,
      ...(includeUsers ? { users: (group.users ?? []).slice(0, 100) } : {}),
    }));
  }

  /**
   * Adds a user to a user group, keeping its current members. Slack only
   * replaces the whole member list, so additions run one at a time.
   */
  addToUserGroup(usergroup: string, user: string) {
    const add = this.userGroupWrites.then(async () => {
      const { users = [] } = await apiLog.track("usergroups.users.list", () => this.web.usergroups.users.list({ usergroup }), { usergroup });
      if (users.includes(user)) return { ok: true, alreadyMember: true };
      await apiLog.track("usergroups.users.update", () => this.web.usergroups.users.update({ usergroup, users: [...users, user].join(",") }), { usergroup, user, members: users.length + 1 });
      log.info("Added a user to a user group", { usergroup, user, members: users.length + 1 });
      return { ok: true, added: true };
    });
    this.userGroupWrites = add.then(() => undefined, () => undefined);
    return add;
  }

  /** Profile fields worth showing the model; email and phone are deliberately left out. */
  async userProfile(user: string) {
    const [{ profile }, labels] = await Promise.all([
      apiLog.track("users.profile.get", () => this.web.users.profile.get({ user }), { user }),
      this.customFieldLabels(),
    ]);
    const fields = Object.entries((profile?.fields ?? {}) as Record<string, { value?: string; alt?: string }>)
      .filter(([, field]) => field?.value)
      .map(([id, field]) => ({ label: labels.get(id) ?? id, value: field.alt || field.value }));
    const expiration = profile?.status_expiration;
    return {
      id: user,
      displayName: profile?.display_name || undefined,
      realName: profile?.real_name || undefined,
      pronouns: profilePronouns(profile?.pronouns),
      title: profile?.title || undefined,
      status: profile?.status_text || profile?.status_emoji ? {
        text: profile?.status_text || undefined,
        emoji: profile?.status_emoji || undefined,
        ...(expiration ? { expires: new Date(expiration * 1000).toISOString() } : {}),
      } : undefined,
      ...(fields.length ? { customFields: fields } : {}),
    };
  }

  private customFieldLabels() {
    this.profileLabels ??= apiLog.track("team.profile.get", () => this.web.team.profile.get())
      .then(({ profile }) => new Map((profile?.fields ?? []).flatMap(({ id, label }) => (id && label ? [[id, label] as const] : []))))
      .catch((error) => {
        log.debug("Custom profile labels unavailable; showing field IDs", { error: error instanceof Error ? error.message : String(error) });
        this.profileLabels = undefined;
        return new Map<string, string>();
      });
    return this.profileLabels;
  }

  async pin(channel: string, ts: string) {
    await apiLog.track("pins.add", () => this.web.pins.add({ channel, timestamp: ts }), { channel, ts });
    this.pins.delete(channel);
  }

  async unpin(channel: string, ts: string) {
    await apiLog.track("pins.remove", () => this.web.pins.remove({ channel, timestamp: ts }), { channel, ts });
    this.pins.delete(channel);
  }

  /** Pinned message timestamps for a channel, briefly cached; failure means "none known", never a failed reply. */
  private pinnedTimestamps(channel: string) {
    const cached = this.pins.get(channel);
    if (cached && Date.now() - cached.at < PIN_CACHE_MS) return cached.timestamps;
    // Not apiLog.track: a failed lookup only means pins stay unmarked, so it must not log at error level.
    const elapsed = timer();
    const timestamps = this.web.pins.list({ channel })
      .then(({ items }) => {
        apiLog.debug("pins.list", { channel, items: items?.length ?? 0, ms: elapsed() });
        return new Set((items ?? []).flatMap((item) => {
          const ts = (item as { message?: { ts?: string } }).message?.ts;
          return ts ? [ts] : [];
        }));
      })
      .catch((error) => {
        apiLog.debug("Pinned messages unavailable; leaving pins unmarked", { channel, error: error instanceof Error ? error.message : String(error), ms: elapsed() });
        this.pins.delete(channel);
        return new Set<string>();
      });
    this.pins.set(channel, { at: Date.now(), timestamps });
    return timestamps;
  }

  async leave(channel: string) {
    await apiLog.track("conversations.leave", () => this.web.conversations.leave({ channel }), { channel });
    this.channels.delete(channel);
    log.info("Left a channel", { channel });
  }

  async setStatus(text: string, emoji: string, expiration: number) {
    await apiLog.track(
      "users.profile.set",
      () => this.web.users.profile.set({ profile: { status_text: text, status_emoji: emoji, status_expiration: expiration } }),
      { chars: text.length, emoji, expiration },
    );
    log.info("Status changed", { text: preview(text, 100), emoji, expiration });
  }

  startTyping(channel: string, threadTs?: string) {
    const send = () => {
      if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ id: ++this.outgoingId, type: "user_typing", channel, thread_ts: threadTs }));
      else log.trace("Typing indicator skipped; gateway not open", { channel, thread: threadTs, readyState: this.socket?.readyState });
    };
    send();
    const timer = setInterval(send, 3_000);
    log.trace("Typing indicator started", { channel, thread: threadTs });
    return () => {
      clearInterval(timer);
      log.trace("Typing indicator stopped", { channel, thread: threadTs });
    };
  }

  private async name(user?: string) {
    if (!user) return "unknown";
    try {
      // Names are kept for an hour; a failed lookup is not kept, so the next message tries again.
      return await this.names.get(user, async () => {
        const info = await this.user(user, false);
        return info?.profile?.display_name || info?.profile?.real_name || info?.name || user;
      });
    } catch (error) {
      log.debug("Name lookup failed; falling back to the raw ID", { user, error: error instanceof Error ? error.message : String(error) });
      return user;
    }
  }

  private async format(messages: SlackMessage[], channel: string) {
    const visible = messages.filter(({ text }) => !isIgnoredMessage(text));
    if (visible.length !== messages.length) log.trace("Filtered ignored messages from history", { channel, dropped: messages.length - visible.length });
    const pinned = visible.length ? await this.pinnedTimestamps(channel) : new Set<string>();
    return Promise.all(visible.map(async (message) => {
      const images = this.imageReferences(message, channel);
      const [author, authorPronouns] = await Promise.all([
        this.name(message.user ?? message.bot_id),
        message.user ? this.userPronouns(message.user) : undefined,
      ]);
      return {
        ts: message.ts,
        authorId: message.user ?? message.bot_id,
        author,
        ...(authorPronouns ? { authorPronouns } : {}),
        text: message.text ?? "",
        thread_ts: message.thread_ts,
        ...historyMessageType(message),
        ...(pinned.has(message.ts) || message.pinned_to?.includes(channel) ? { pinned: true } : {}),
        ...(images.length ? { images } : {}),
      };
    }));
  }

  private imageReferences(message: SlackMessage, channel: string) {
    const sources: ImageSource[] = [];
    for (const file of message.files ?? []) {
      if (!file.mimetype?.startsWith("image/") || !file.id) continue;
      sources.push({ id: `image_${file.id}`, fileId: file.id, name: file.name ?? file.title, url: this.imageUrl(file) });
    }
    for (const [index, attachment] of (message.attachments ?? []).entries()) {
      const url = attachment.image_url ?? attachment.thumb_url;
      if (url) sources.push({ id: this.attachmentImageId(channel, message.ts, index), name: attachment.title, url });
    }
    for (const [index, block] of (message.blocks ?? []).entries()) {
      if (!block || typeof block !== "object" || (block as { type?: string }).type !== "image") continue;
      const image = block as { image_url?: string; alt_text?: string; slack_file?: { id?: string } };
      const fileId = image.slack_file?.id;
      if (image.image_url || fileId) sources.push({ id: fileId ? `image_${fileId}` : this.attachmentImageId(channel, message.ts, index + (message.attachments?.length ?? 0)), name: image.alt_text, url: image.image_url, fileId });
    }
    const unique = [...new Map(sources.map((source) => [source.id, source])).values()];
    for (const source of unique) {
      this.images.delete(source.id);
      this.images.set(source.id, source);
    }
    let evicted = 0;
    while (this.images.size > 500) {
      this.images.delete(this.images.keys().next().value!);
      evicted++;
    }
    if (evicted) log.debug("Evicted the oldest image references", { evicted, tracked: this.images.size });
    if (unique.length) log.trace("Registered image references", { channel, ts: message.ts, images: unique.map(({ id }) => id), tracked: this.images.size });
    return unique.map(({ id, name }) => ({ id, name }));
  }

  private imageUrl(file: SlackImage) {
    return file.thumb_1024 ?? file.thumb_800 ?? file.thumb_720 ?? file.thumb_480 ?? file.url_private;
  }

  private attachmentImageId(channel: string, ts: string, index: number) {
    return `image_${channel}_${ts.replace(/\W/g, "_")}_${index}`;
  }

  private cookieHeader() {
    return `d=${this.cookie}${this.cookieS ? `; d-s=${this.cookieS}` : ""}`;
  }

  private async gatewayUrl() {
    const elapsed = timer();
    const auth = await apiLog.track("auth.test", () => this.web.auth.test(), { purpose: "gateway" });
    if (!auth.url) throw new Error("Slack auth.test returned no workspace URL");
    const host = new URL(auth.url).hostname;
    const body = new URLSearchParams({ token: this.token, _x_reason: "client.userBoot", _x_mode: "online", _x_sonic: "true", _x_app_name: "client" });
    gatewayLog.debug("Requesting client.userBoot", { host });
    const response = await fetch(`https://${host}/api/client.userBoot`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: this.cookieHeader() },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    const boot = await response.json() as { ok: boolean; error?: string; workspaces?: { id: string; domain: string }[] };
    if (!boot.ok) {
      gatewayLog.error("client.userBoot rejected the session", { host, status: response.status, error: boot.error });
      throw new Error(`client.userBoot: ${boot.error}`);
    }
    const domain = host.replace(/\.slack\.com$/, "");
    const workspace = boot.workspaces?.find((item) => item.domain === domain) ?? (boot.workspaces?.length === 1 ? boot.workspaces[0] : undefined);
    if (!workspace) {
      gatewayLog.error("client.userBoot returned no matching workspace", { host, domain, workspaces: boot.workspaces?.map(({ domain: name }) => name) });
      throw new Error(`client.userBoot did not return ${domain}`);
    }
    gatewayLog.info("Resolved gateway workspace", { host, domain, workspace: workspace.id, ms: elapsed() });
    const query = new URLSearchParams({ token: this.token, gateway_server: workspace.id, slack_client: "desktop", flannel: "3", lazy_channels: "1" });
    return `wss://wss-primary.slack.com/?${query}`;
  }

  /**
   * Reconnects with exponential backoff and jitter. After a few failures in a
   * row the gateway URL is fetched again, since a stale one never recovers.
   */
  private scheduleReconnect() {
    clearTimeout(this.reconnect);
    const failures = this.reconnectFailures++;
    const delay = Math.min(MAX_RECONNECT_DELAY_MS, 2_000 * 2 ** failures) * (0.75 + Math.random() * 0.5);
    gatewayLog.info("Reconnecting to the Slack gateway", { attempt: this.connections + 1, failures, delayMs: Math.round(delay) });
    this.reconnect = setTimeout(async () => {
      if (this.stopped) return;
      if (failures >= 3) {
        try {
          gatewayLog.info("Refreshing the gateway URL after repeated failures", { failures });
          this.gateway = await this.gatewayUrl();
        } catch (error) {
          gatewayLog.failure("Refreshing the gateway URL failed", error, { failures });
          this.scheduleReconnect();
          return;
        }
      }
      // A failed connect closes its socket, and the close handler schedules the next try.
      this.connect().catch((error) => gatewayLog.failure("Slack reconnect failed", error, { attempt: this.connections, failures: this.reconnectFailures }));
    }, delay);
  }

  private connect() {
    return new Promise<void>((resolve, reject) => {
      const attempt = ++this.connections;
      const elapsed = timer();
      gatewayLog.debug("Opening gateway socket", { attempt });
      const socket = new WebSocket(this.gateway!, {
        origin: "https://app.slack.com",
        headers: { Cookie: this.cookieHeader(), "User-Agent": "Mozilla/5.0 Chrome/136.0.0.0 Safari/537.36" },
      });
      this.socket = socket;
      let opened = false;
      socket.once("open", () => {
        opened = true;
        this.lastGatewayMessage = Date.now();
        clearInterval(this.ping);
        this.ping = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          const silentMs = Date.now() - this.lastGatewayMessage;
          if (silentMs > GATEWAY_SILENCE_MS) {
            // A half-open socket never closes by itself; end it so the close handler reconnects.
            gatewayLog.warn("Gateway went silent; dropping the socket", { attempt, silentMs });
            socket.terminate();
            return;
          }
          socket.send(JSON.stringify({ type: "ping", id: ++this.outgoingId }));
        }, 30_000);
        gatewayLog.info("Slack browser gateway connected", { attempt, ms: elapsed() });
        resolve();
      });
      socket.on("message", (data) => {
        this.lastGatewayMessage = Date.now();
        this.reconnectFailures = 0;
        try {
          const event = JSON.parse(data.toString()) as SlackMessage & { type?: string };
          if (event.type === "user_change") {
            const id = (event.user as unknown as { id?: unknown } | undefined)?.id;
            if (typeof id === "string") {
              this.users.delete(id);
              this.names.delete(id);
              this.pronouns.delete(id);
            }
          }
          for (const handler of this.eventHandlers) {
            try {
              handler(event as unknown as Record<string, unknown>);
            } catch (error) {
              gatewayLog.failure("Gateway event handler failed", error, { type: event.type ?? "unknown" });
            }
          }
          if (event.type !== "message") {
            gatewayLog.trace("Gateway event ignored", { type: event.type ?? "unknown", bytes: data.toString().length });
            return;
          }
          this.events++;
          if (!this.handler) {
            gatewayLog.warn("Message event dropped; no handler registered", messageRef(event));
            return;
          }
          gatewayLog.debug("Message event received", { ...messageRef(event), events: this.events });
          void this.handler(event).catch((error) => log.failure("Message handling failed", error, messageRef(event)));
        } catch (error) {
          gatewayLog.failure("Invalid Slack gateway event", error, { bytes: data.toString().length, payload: preview(data.toString(), 200) });
        }
      });
      socket.on("error", (error) => {
        if (!opened) {
          gatewayLog.failure("Gateway connection failed", error, { attempt, ms: elapsed() });
          reject(error);
        } else {
          gatewayLog.failure("Gateway socket error", error, { attempt, events: this.events });
        }
      });
      socket.once("close", (code, reason) => {
        // A socket that was already replaced must not start a second reconnect loop.
        const current = this.socket === socket;
        if (current) clearInterval(this.ping);
        gatewayLog.warn("Gateway socket closed", {
          attempt,
          code,
          reason: reason.toString() || undefined,
          events: this.events,
          uptimeMs: elapsed(),
          reconnecting: !this.stopped && current,
        });
        if (!this.stopped && current) this.scheduleReconnect();
      });
    });
  }
}
