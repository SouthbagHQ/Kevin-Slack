import WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import { Slack } from "../src/slack.js";

describe("Slack", () => {
  it("sends typing indicators in the current thread", () => {
    const slack = new Slack("token", "cookie");
    const send = vi.fn();
    Object.assign(slack, { socket: { readyState: WebSocket.OPEN, send } });

    const stop = slack.startTyping("C123", "123.456");
    stop();

    expect(JSON.parse(send.mock.calls[0]![0]!)).toEqual({ id: 1, type: "user_typing", channel: "C123", thread_ts: "123.456" });
  });

  it("replaces Slack image files with IDs and loads them only on demand", async () => {
    const slack = new Slack("token", "cookie");
    const message = {
      channel: "C123",
      ts: "123.456",
      text: "look",
      files: [{ id: "F123", name: "receipt.png", mimetype: "image/png", url_private: "https://files.slack.com/receipt.png" }],
    };

    expect(slack.modelMessage(message)).toEqual({
      channel: "C123",
      ts: "123.456",
      text: "look",
      messageType: {
        kind: "message",
        visibility: "channel",
        fromBot: false,
        inThread: false,
      },
      images: [{ id: "image_F123", name: "receipt.png" }],
    });

    const fetch = vi.fn(async () => new Response(Uint8Array.from([1, 2, 3]), { headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect(await slack.viewImage("image_F123")).toEqual({ id: "image_F123", name: "receipt.png", url: "data:image/png;base64,AQID" });
      expect(fetch).toHaveBeenCalledWith("https://files.slack.com/receipt.png", expect.objectContaining({ headers: { Authorization: "Bearer token", Cookie: "d=cookie" } }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps only the fields Kevin uses from a raw Slack event", () => {
    const slack = new Slack("token", "cookie");
    const raw = { channel: "C1", ts: "1.0", user: "U1", text: "hi", team: "T1", client_msg_id: "x", user_profile: { image_72: "https://a" }, event_ts: "1.0" };
    expect(slack.modelMessage(raw as never)).toEqual({ channel: "C1", ts: "1.0", user: "U1", text: "hi", messageType: { kind: "message", visibility: "channel", fromBot: false, inThread: false } });
  });

  it("labels ephemeral messages in model context", () => {
    const slack = new Slack("token", "cookie");
    expect(slack.modelMessage({
      channel: "C123",
      ts: "123.456",
      text: "only you",
      bot_id: "B1",
      is_ephemeral: true,
      hidden: true,
    })).toEqual({
      channel: "C123",
      ts: "123.456",
      text: "only you",
      bot_id: "B1",
      messageType: {
        kind: "ephemeral",
        visibility: "ephemeral",
        fromBot: true,
        inThread: false,
        note: "Only visible to Kevin in this channel; not stored in channel history for others",
      },
    });
  });

  it("marks pinned messages in history and refreshes after pinning", async () => {
    const slack = new Slack("token", "cookie");
    vi.spyOn(slack.web.conversations, "history").mockResolvedValue({
      ok: true,
      messages: [
        { ts: "3.0", user: "U1", text: "legacy pin", pinned_to: ["C123"] } as never,
        { ts: "2.0", user: "U1", text: "listed pin" },
        { ts: "1.0", user: "U1", text: "plain" },
      ],
    });
    const list = vi.spyOn(slack.web.pins, "list").mockResolvedValue({ ok: true, items: [{ type: "message", message: { ts: "2.0" } } as never] });
    vi.spyOn(slack.web.pins, "add").mockResolvedValue({ ok: true });
    vi.spyOn(slack.web.users, "info").mockResolvedValue({ ok: true, user: { name: "bob", profile: { pronouns: "" } } });

    const history = await slack.history("C123");
    expect(history.map(({ ts, pinned }) => [ts, pinned ?? false])).toEqual([["3.0", true], ["2.0", true], ["1.0", false]]);
    await slack.history("C123");
    expect(list).toHaveBeenCalledTimes(1);

    await slack.pin("C123", "1.0");
    await slack.history("C123");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("treats an unavailable pin list as no pins", async () => {
    const slack = new Slack("token", "cookie");
    vi.spyOn(slack.web.conversations, "history").mockResolvedValue({ ok: true, messages: [{ ts: "1.0", user: "U1", text: "hi" }] });
    vi.spyOn(slack.web.pins, "list").mockRejectedValue(new Error("missing_scope"));
    vi.spyOn(slack.web.users, "info").mockResolvedValue({ ok: true, user: { name: "bob", profile: { pronouns: "" } } });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await slack.history("C123")).toMatchObject([{ ts: "1.0", text: "hi" }]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("formats every outgoing message and supports thread broadcast", async () => {
    const slack = new Slack("token", "cookie");
    const postMessage = vi.spyOn(slack.web.chat, "postMessage").mockResolvedValue({ ok: true, ts: "5.0" });

    await slack.post("C123", "<!channel> **Fee** applied.", "1.0", true);
    expect(postMessage).toHaveBeenLastCalledWith({
      channel: "C123",
      text: "@\u2060channel *Fee* applied.",
      thread_ts: "1.0",
      reply_broadcast: true,
      unfurl_links: false,
      unfurl_media: false,
    });

    await slack.post("C123", "Top level.");
    expect(postMessage).toHaveBeenLastCalledWith({ channel: "C123", text: "Top level.", unfurl_links: false, unfurl_media: false });

    await expect(slack.post("C123", "   ")).rejects.toThrow(/empty/);
    expect(postMessage).toHaveBeenCalledTimes(2);

    const command = JSON.stringify({ v: 1, query: "__init__ **live** @here", pad: "x".repeat(3_000) });
    await slack.postVerbatim("D1", command);
    expect(postMessage).toHaveBeenLastCalledWith({ channel: "D1", text: command, unfurl_links: false, unfurl_media: false });
  });

  it("includes self-described pronouns in sender profiles and channel and thread history", async () => {
    const slack = new Slack("token", "cookie");
    const info = vi.spyOn(slack.web.users, "info").mockImplementation(async ({ user }) => {
      if (user === "U3") throw new Error("profile unavailable");
      return { ok: true, user: { id: user, profile: { display_name: user, pronouns: user === "U1" ? "  they/she  " : "  " } } };
    });
    vi.spyOn(slack.web.users.profile, "get").mockRejectedValue(new Error("profile unavailable"));
    const messages = ["U1", "U2", "U3"].map((user, index) => ({ user, ts: `${index}.0`, text: "hi" }));
    vi.spyOn(slack.web.conversations, "history").mockResolvedValue({ ok: true, messages });
    vi.spyOn(slack.web.conversations, "replies").mockResolvedValue({ ok: true, messages });
    vi.spyOn(slack.web.pins, "list").mockResolvedValue({ ok: true, items: [] });
    expect(await slack.userInfo("U1")).toMatchObject({ pronouns: "they/she" });
    for (const history of [await slack.history("D1"), await slack.replies("C1", "0.0")]) {
      expect(history[0]).toMatchObject({ authorId: "U1", author: "U1", authorPronouns: "they/she" });
      expect(history[1]).not.toHaveProperty("authorPronouns");
      expect(history[2]).toMatchObject({ author: "U3" });
      expect(history[2]).not.toHaveProperty("authorPronouns");
    }
    expect(info.mock.calls.filter(([args]) => args.user === "U1")).toHaveLength(1);
  });

  it("falls back to the profile endpoint once when users.info omits pronouns", async () => {
    const slack = new Slack("token", "cookie");
    vi.spyOn(slack.web.users, "info").mockImplementation(async ({ user }) => ({ ok: true, user: { id: user, is_bot: user === "UBOT" } }));
    const get = vi.spyOn(slack.web.users.profile, "get").mockResolvedValue({ ok: true, profile: { pronouns: "ze/zir", email: "not-in-context@example.com" } });
    const [sender, pronouns] = await Promise.all([slack.userInfo("U1"), slack.userPronouns("U1")]);
    expect(sender).toMatchObject({ pronouns: "ze/zir" });
    expect(JSON.stringify(sender)).not.toContain("example.com");
    expect(pronouns).toBe("ze/zir");
    expect(await slack.userPronouns("UBOT")).toBeUndefined();
    expect(get).toHaveBeenCalledExactlyOnceWith({ user: "U1" });
  });

  it("omits blank, multiline and overlong profile pronouns without guessing", async () => {
    const slack = new Slack("token", "cookie");
    const values = new Map([["U1", "  "], ["U2", "he/him\nnot profile data"], ["U3", "x".repeat(101)]]);
    vi.spyOn(slack.web.users, "info").mockImplementation(async ({ user }) => ({ ok: true, user: { id: user, profile: { pronouns: values.get(user) } } }));
    for (const user of values.keys()) expect(await slack.userPronouns(user)).toBeUndefined();
  });

  it("returns profiles without contact details and with labeled custom fields", async () => {
    const slack = new Slack("token", "cookie");
    vi.spyOn(slack.web.users.profile, "get").mockResolvedValue({
      ok: true,
      profile: {
        display_name: "Bob",
        real_name: "Bob Smith",
        pronouns: "they/them",
        email: "bob@example.com",
        phone: "555",
        status_text: "Lunch",
        status_emoji: ":sandwich:",
        status_expiration: 1_767_225_600,
        fields: { Xf1: { value: "Treasury", alt: "" }, Xf2: { value: "", alt: "" } },
      },
    });
    vi.spyOn(slack.web.team.profile, "get").mockResolvedValue({ ok: true, profile: { fields: [{ id: "Xf1", label: "Department" }] } });

    const profile = await slack.userProfile("U1");
    expect(profile).toEqual({
      id: "U1",
      displayName: "Bob",
      realName: "Bob Smith",
      pronouns: "they/them",
      title: undefined,
      status: { text: "Lunch", emoji: ":sandwich:", expires: "2026-01-01T00:00:00.000Z" },
      customFields: [{ label: "Department", value: "Treasury" }],
    });
    expect(JSON.stringify(profile)).not.toMatch(/example\.com|555/);
  });

  it("lists user groups without offering a mention", async () => {
    const slack = new Slack("token", "cookie");
    const list = vi.spyOn(slack.web.usergroups, "list").mockResolvedValue({
      ok: true,
      usergroups: [{ id: "S1", handle: "finance", name: "Finance", description: "", user_count: 2, users: ["U1", "U2"] }],
    });
    expect(await slack.userGroups(true)).toEqual([{ id: "S1", handle: "finance", name: "Finance", description: undefined, members: 2, users: ["U1", "U2"] }]);
    expect(list).toHaveBeenCalledWith({ include_users: true, include_count: true });
    expect(await slack.userGroups()).toEqual([{ id: "S1", handle: "finance", name: "Finance", description: undefined, members: 2 }]);
  });

  it("adds a user to a user group without dropping its members, one change at a time", async () => {
    const slack = new Slack("token", "cookie");
    let members = ["U1"];
    const list = vi.fn(async () => ({ ok: true, users: [...members] }));
    const update = vi.fn(async ({ users }: { users: string }) => {
      members = users.split(",");
      return { ok: true };
    });
    Object.assign(slack.web, { usergroups: { users: { list, update } } });

    const [first, second] = await Promise.all([slack.addToUserGroup("S1", "U2"), slack.addToUserGroup("S1", "U3")]);
    expect(first).toEqual({ ok: true, added: true });
    expect(second).toEqual({ ok: true, added: true });
    expect(members).toEqual(["U1", "U2", "U3"]);
    expect(await slack.addToUserGroup("S1", "U2")).toEqual({ ok: true, alreadyMember: true });
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("lets a user group be pinged only in the channel it is allowed in", async () => {
    const slack = new Slack("token", "cookie");
    const postMessage = vi.fn(async (_args: { channel: string; text: string }) => ({ ok: true, ts: "1.0" }));
    Object.assign(slack.web, { chat: { postMessage } });
    slack.allowGroupPing("CKEVIN", "S1");

    await slack.post("CKEVIN", "<!subteam^S1> Notice.");
    await slack.post("COTHER", "<!subteam^S1> Notice.");
    expect(postMessage.mock.calls.map(([args]) => args.text)).toEqual(["<!subteam^S1> Notice.", "@\u2060group Notice."]);
  });
});
