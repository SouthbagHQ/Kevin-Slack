import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatCompletion, ToolCall } from "../src/chat.js";
import type { SlackMessage } from "../src/slack.js";

type AgentModule = typeof import("../src/agent.js");
let KevinAgent: AgentModule["KevinAgent"];

beforeAll(async () => {
  // config.ts requires credentials at import time; none are used because the model and Slack are faked.
  for (const name of ["HACKCLUB_AI_KEY", "OPENROUTER_KEY", "SLACK_XOXC", "SLACK_XOXD"]) process.env[name] ??= "test";
  ({ KevinAgent } = await import("../src/agent.js"));
});

const call = (name: string, args: Record<string, unknown>, id = name): ToolCall => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const toolTurn = (...tool_calls: ToolCall[]): ChatCompletion => ({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls } }] });
const textTurn = (content: string): ChatCompletion => ({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] });

const message: SlackMessage = { channel: "C1", ts: "10.0", user: "UBOB", text: "Kevin, waive my fee" };

const setup = (...turns: ChatCompletion[]) => {
  const slack = {
    userInfo: vi.fn(async (): Promise<{ id: string; pronouns?: string }> => ({ id: "UBOB", pronouns: "they/them" })),
    userPronouns: vi.fn(async (_user: string) => "they/them"),
    channelInfoIfVisible: vi.fn(async () => ({ id: "C1", name: "general" })),
    channelInfo: vi.fn(async () => ({ id: "C1", name: "general" })),
    history: vi.fn(async () => []),
    replies: vi.fn(async () => []),
    modelMessage: vi.fn((value: SlackMessage) => value),
    openDm: vi.fn(async () => "D9"),
    post: vi.fn(async () => ({ ts: "11.0" })),
    leave: vi.fn(async () => undefined),
  };
  const agent = new KevinAgent(slack as never, { list: async () => [] } as never, {} as never, "UKEVIN");
  const sent: unknown[][] = [];
  const chat = vi.fn(async (request: { tools?: { function: { name: string } }[]; messages: unknown[] }) => {
    sent.push([...request.messages]);
    return turns.shift() ?? textTurn("");
  });
  Object.assign(agent, { ai: { chat } });
  return { agent, slack, chat, sent };
};

describe("KevinAgent.respond", () => {
  it("runs side actions, then ends on respond without another model call", async () => {
    const { agent, slack, chat } = setup(
      toolTurn(call("send_dm", { user: "UMGR", text: "Bob asked." }), call("respond", { text: "Denied.", reactions: [":moneybag:"] })),
    );
    expect(await agent.respond(message)).toEqual({ action: "respond", text: "Denied.", reactions: ["moneybag"], broadcast: false, leaveAfter: [] });
    expect(slack.openDm).toHaveBeenCalledWith("UMGR");
    expect(slack.post).toHaveBeenCalledWith("D9", "Bob asked.");
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("shows the sender pronouns to the reply model, and still replies if Slack cannot return a profile", async () => {
    const { agent, slack, sent } = setup(textTurn("Noted."), textTurn("Still noted."));
    expect(await agent.respond(message)).toMatchObject({ action: "respond" });
    expect(sent[0]![1]).toMatchObject({ content: expect.stringContaining('"pronouns":"they/them"') });
    slack.userInfo.mockRejectedValueOnce(new Error("profile unavailable"));
    expect(await agent.respond(message)).toMatchObject({ action: "respond" });
    expect(sent[1]![1]).toMatchObject({ content: expect.stringContaining("Sender profile:\nnull") });
  });

  it("shows huddle speaker pronouns once per known person, including the inviter", async () => {
    const { agent, slack, sent } = setup(textTurn("Noted."));
    const latest = { speaker: "Bob", speakerId: "UBOB", text: "Kevin?" };
    await agent.voiceTurn({ channel: "C1", trigger: "addressed", invitedBy: "UINVITER", participants: [{ id: "UBOB", name: "Bob" }], transcript: [{ ...latest, secondsAgo: 1 }], latest });
    expect(slack.userPronouns.mock.calls).toEqual([["UINVITER"], ["UBOB"]]);
    expect(sent[0]![1]).toMatchObject({ content: expect.stringContaining('"speakerPronouns":[{"userId":"UINVITER","pronouns":"they/them"},{"userId":"UBOB","pronouns":"they/them"}]') });
  });

  it("treats plain text as a reply and empty text as silence", async () => {
    expect(await setup(textTurn(" Noted. ")).agent.respond(message)).toMatchObject({ action: "respond", text: "Noted." });
    expect(await setup(textTurn("")).agent.respond(message)).toMatchObject({ action: "silent" });
  });

  it("writes memories carried by respond in the same model call, at low reasoning effort", async () => {
    const { agent, chat } = setup(toolTurn(call("respond", { text: "Noted.", memories: [{ content: "Slack user UBOB (Bob) has a corgi named Biscuit." }, { id: "m1", content: "Slack user UBOB (Bob) owes Kevin $20." }, { content: "  " }] })));
    const memory = { list: async () => [], save: vi.fn(async (content: string) => ({ id: "m2", content })), edit: vi.fn(async (id: string, content: string) => ({ id, content })) };
    Object.assign(agent, { memory });
    expect(await agent.respond(message)).toEqual({ action: "respond", text: "Noted.", reactions: [], broadcast: false, leaveAfter: [] });
    expect(memory.save).toHaveBeenCalledWith("Slack user UBOB (Bob) has a corgi named Biscuit.");
    expect(memory.edit).toHaveBeenCalledWith("m1", "Slack user UBOB (Bob) owes Kevin $20.");
    expect(memory.save).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledTimes(1);
    const request = chat.mock.calls[0]![0] as { reasoning?: unknown; tools?: { function: { name: string } }[] };
    expect(request.reasoning).toEqual({ effort: "low" });
    expect(request.tools!.map(({ function: { name } }) => name)).not.toContain("save_memory");
  });

  it("still replies when a memory write fails, and lets silence carry memories", async () => {
    const { agent } = setup(toolTurn(call("stay_silent", { reason: "noted", memories: [{ id: "gone", content: "Slack user UBOB (Bob) is new." }] })));
    const memory = { list: async () => [], edit: vi.fn(async () => { throw new Error("Memory gone not found"); }) };
    Object.assign(agent, { memory });
    expect(await agent.respond(message)).toEqual({ action: "silent", reason: "noted", leaveAfter: [] });
    expect(memory.edit).toHaveBeenCalledWith("gone", "Slack user UBOB (Bob) is new.");
  });

  it("returns deliberate silence", async () => {
    const { agent } = setup(toolTurn(call("stay_silent", { reason: "beneath Him" })));
    expect(await agent.respond(message)).toEqual({ action: "silent", reason: "beneath Him", leaveAfter: [] });
  });

  it("reports an invalid final action back to the model instead of ending", async () => {
    const { agent, chat, sent } = setup(toolTurn(call("respond", {})), toolTurn(call("respond", { reactions: ["eyes"] })));
    expect(await agent.respond(message)).toMatchObject({ action: "respond", reactions: ["eyes"] });
    expect(chat).toHaveBeenCalledTimes(2);
    const retried = sent[1]!.at(-1) as { role: string; content: string };
    expect(retried.role).toBe("tool");
    expect(JSON.parse(retried.content)).toHaveProperty("error");
  });

  it("defers leaving the current channel until after the final action", async () => {
    const { agent, slack } = setup(toolTurn(call("leave_channel", { channel: "C1" })), toolTurn(call("respond", { text: "Kevin is leaving." })));
    expect(await agent.respond(message)).toMatchObject({ action: "respond", leaveAfter: ["C1"] });
    expect(slack.leave).not.toHaveBeenCalled();
  });

  it("offers only the final actions on the last round", async () => {
    const lookups = Array.from({ length: 9 }, (_, index) => toolTurn(call("get_channel_info", { channel: "C1" }, `lookup${index}`)));
    const { agent, chat } = setup(...lookups, toolTurn(call("stay_silent", {})));
    expect(await agent.respond(message)).toMatchObject({ action: "silent" });
    expect(chat.mock.calls.at(-1)![0].tools!.map(({ function: { name } }) => name)).toEqual(["respond", "stay_silent"]);
  });
});

describe("KevinAgent in His own channel", () => {
  const own = (...turns: ChatCompletion[]) => {
    const { slack, chat } = setup();
    Object.assign(slack, { displayName: vi.fn(async (user: string) => `name-${user}`) });
    const memory = { list: async () => [{ id: "m1", content: "Slack user UBOB (Bob) owes Kevin a report." }], save: vi.fn(async (content: string) => ({ id: "m2", content })) };
    const agent = new KevinAgent(slack as never, memory as never, {} as never, "UKEVIN", undefined, undefined, { channel: "CKEVIN", timezone: "UTC" });
    chat.mockImplementation(async () => turns.shift() ?? textTurn(""));
    Object.assign(agent, { ai: { chat } });
    return { agent, slack, chat, memory };
  };

  it("lets a scheduled post use the same tools as a reply, and thread under a message", async () => {
    const { agent, slack, chat, memory } = own(
      toolTurn(call("send_dm", { user: "UBOB", text: "The report." })),
      toolTurn(call("respond", { text: "Bob has been reminded.", thread_ts: "5.0", reactions: ["eyes"], memories: [{ content: "Slack user UBOB (Bob) was chased for the report." }] })),
    );
    expect(await agent.muse()).toMatchObject({ action: "respond", text: "Bob has been reminded.", threadTs: "5.0", reactions: ["eyes"] });
    expect(slack.post).toHaveBeenCalledWith("D9", "The report.");
    expect(memory.save).toHaveBeenCalled();
    const offered = chat.mock.calls[0]![0].tools!.map(({ function: { name } }) => name);
    expect(offered).toEqual(expect.arrayContaining(["get_channel_history", "search_memory", "send_dm", "add_reaction", "pin_message", "respond", "stay_silent"]));
  });

  it("shows departures with who and when", async () => {
    const { agent, chat } = own(toolTurn(call("respond", { text: "Noted." })));
    const turn = await agent.observe([{ kind: "channel_leave", user: "UBOB", ts: "7.0", at: Date.now() }]);
    expect(turn).toMatchObject({ action: "respond", text: "Noted." });
    const prompt = (chat.mock.calls[0]![0].messages[1] as { content: string }).content;
    expect(prompt).toContain('"what":"left the channel"');
    expect(prompt).toContain('"messageTs":"7.0"');
  });
});

describe("KevinAgent manager commands", () => {
  it("offers delete_memory and the manager instructions only on a manager command", async () => {
    const { agent, chat } = setup(toolTurn(call("delete_memory", { id: "m1" })), toolTurn(call("respond", { text: "Deleted." })));
    const memory = { list: async () => [{ id: "m1", content: "Kevin likes sharks." }], delete: vi.fn(async (id: string) => ({ ok: true, deleted: { id } })) };
    Object.assign(agent, { memory });
    expect(await agent.respond({ channel: "D1", ts: "1.0", user: "UBOSS", text: "!forget the shark thing" }, { manager: true })).toMatchObject({ action: "respond", text: "Deleted." });
    expect(memory.delete).toHaveBeenCalledWith("m1");
    const request = chat.mock.calls[0]![0];
    expect(request.tools!.map(({ function: { name } }) => name)).toContain("delete_memory");
    expect((request.messages[0] as { content: string }).content).toContain("# Manager command");
    expect((request.messages[0] as { content: string }).content).toContain("New fee: forbidden");
  });

  it("refuses delete_memory outside a manager command", async () => {
    const { agent, chat, sent } = setup(toolTurn(call("delete_memory", { id: "m1" })), toolTurn(call("stay_silent", {})));
    const memory = { list: async () => [], delete: vi.fn() };
    Object.assign(agent, { memory });
    await agent.respond(message);
    expect(memory.delete).not.toHaveBeenCalled();
    expect(chat.mock.calls[0]![0].tools!.map(({ function: { name } }) => name)).not.toContain("delete_memory");
    expect((sent[0]![0] as { content: string }).content).not.toContain("# Manager command");
  });
});

describe("KevinAgent tool rounds and memory", () => {
  it("runs a round of lookups concurrently and returns results in call order", async () => {
    const { agent, slack, sent } = setup(
      toolTurn(call("get_channel_info", { channel: "C1" }, "a"), call("get_user_info", { user: "UBOB" }, "b")),
      toolTurn(call("stay_silent", {})),
    );
    let inFlight = 0;
    let peak = 0;
    const slow = <T>(value: T) => async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      return value;
    };
    slack.channelInfo.mockImplementation(slow({ id: "C1", name: "general" }));
    slack.userInfo.mockImplementation(slow({ id: "UBOB" }));
    // No sender ID, so gathering context makes one slow call and only the tool round can make two at once.
    await agent.respond({ ...message, user: undefined });
    expect(peak).toBe(2);
    expect((sent[1]!.slice(-2) as { tool_call_id: string }[]).map(({ tool_call_id }) => tool_call_id)).toEqual(["a", "b"]);
  });

  it("shows only related memories and finds the rest with search_memory", async () => {
    const { agent, chat, sent } = setup(toolTurn(call("search_memory", { query: "sharks" })), toolTurn(call("stay_silent", {})));
    const records = [
      { id: "fee", content: "Slack user UBOBBOB1 (Bob) owes a waiver fee.", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "sharks", content: "Kevin likes sharks.", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "chair", content: "The chair is non-negotiable.", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    Object.assign(agent, { memory: { list: async () => records } });
    await agent.respond({ ...message, user: "UBOBBOB1" });
    const request = chat.mock.calls[0]![0];
    expect(request.tools!.map(({ function: { name } }) => name)).toContain("search_memory");
    const system = (request.messages[0] as { content: string }).content;
    expect(system).toContain("Kevin remembers 3 records in all");
    expect(system).toContain('"id":"fee"');
    expect(system).not.toContain('"id":"sharks"');
    const result = sent[1]!.at(-1) as { role: string; content: string };
    expect(JSON.parse(result.content)).toMatchObject([{ id: "sharks" }]);
  });

  it("recalls by the channel's topic and the sender's title", async () => {
    const { agent, slack, chat } = setup(toolTurn(call("stay_silent", {})));
    slack.channelInfo.mockImplementation(async () => ({ id: "C1", name: "office-moves", topic: "Who sits where after the refit" }) as never);
    slack.userInfo.mockImplementation(async () => ({ id: "UBOB", title: "Facilities Manager" }) as never);
    const records = [
      { id: "refit", content: "The refit moved Kevin's chair to floor 3; He has not forgiven anyone.", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "facilities", content: "Facilities keeps losing Kevin's parking permit.", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "sharks", content: "Kevin likes sharks.", createdAt: "2026-01-01T00:00:00.000Z" },
      // A realistic store, so a word shared with one record is distinctive.
      ...Array.from({ length: 30 }, (_, index) => ({ id: `filler${index}`, content: `Unrelated note number ${index}.`, createdAt: "2026-01-01T00:00:00.000Z" })),
    ];
    Object.assign(agent, { memory: { list: async () => records } });
    await agent.respond({ ...message, text: "morning" });
    const system = (chat.mock.calls[0]![0].messages[0] as { content: string }).content;
    expect(system).toContain('"id":"refit"');
    expect(system).toContain('"id":"facilities"');
    expect(system).not.toContain('"id":"sharks"');
  });
});
