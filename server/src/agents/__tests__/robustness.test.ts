import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { env } from "../../config/env";
import { AgentStore } from "../agentStore";
import { deliverToAgent } from "../agentGateway";
import { isLocalRequest } from "../access";
import type { SequencedEvent } from "../types";

function fakeReq(socketIp: string, forwardedFor?: string): Request {
  return {
    socket: { remoteAddress: socketIp },
    header: (name: string) => (name.toLowerCase() === "x-forwarded-for" ? forwardedFor : undefined),
  } as unknown as Request;
}

describe("isLocalRequest", () => {
  it("accepts direct loopback requests", () => {
    expect(isLocalRequest(fakeReq("127.0.0.1"))).toBe(true);
    expect(isLocalRequest(fakeReq("::1"))).toBe(true);
  });

  it("rejects network clients, also when they come through the local dev proxy", () => {
    expect(isLocalRequest(fakeReq("192.168.1.20"))).toBe(false);
    expect(isLocalRequest(fakeReq("127.0.0.1", "192.168.1.20"))).toBe(false);
    // A client cannot spoof its way in: the proxy appends the real address.
    expect(isLocalRequest(fakeReq("127.0.0.1", "127.0.0.1, 192.168.1.20"))).toBe(false);
  });

  it("accepts the local browser through the dev proxy", () => {
    expect(isLocalRequest(fakeReq("127.0.0.1", "::1"))).toBe(true);
  });
});

describe("event sequence", () => {
  it("numbers every event strictly increasing and exposes the latest number", () => {
    const store = new AgentStore(null);
    const seqs: number[] = [];
    store.on("event", (e: SequencedEvent) => seqs.push(e.seq));
    store.upsertAgent({ id: "max", name: "Max" });
    const task = store.createTask("max", "Test");
    store.addMessage(task.id, "agent", "Hallo");
    expect(seqs.length).toBeGreaterThan(2);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(store.seq).toBe(seqs[seqs.length - 1]);
  });
});

describe("persistence", () => {
  const dirs: string[] = [];
  const tmpFile = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-"));
    dirs.push(dir);
    return path.join(dir, "state.json");
  };
  afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

  it("writes the latest state and loads it again", async () => {
    const file = tmpFile();
    const store = new AgentStore(file);
    store.upsertAgent({ id: "max", name: "Max" });
    const task = store.createTask("max", "Erster Auftrag");
    for (let i = 0; i < 50; i++) store.addMessage(task.id, "agent", `Teil ${i}`, { append: true });
    await store.flush();

    const reloaded = new AgentStore(file);
    expect(reloaded.getTask(task.id)?.instruction).toBe("Erster Auftrag");
    expect(reloaded.listMessages(task.id)[0].text).toContain("Teil 49");
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  });

  it("keeps a copy of a corrupt state file instead of silently dropping it", () => {
    const file = tmpFile();
    fs.writeFileSync(file, "{ kaputt");
    const store = new AgentStore(file);
    expect(store.listTasks()).toHaveLength(0);
    const backups = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith("state.json.defekt-"));
    expect(backups).toHaveLength(1);
  });
});

describe("deliverToAgent", () => {
  const original = { ...env.agents };
  afterEach(() => {
    Object.assign(env.agents, original);
    vi.unstubAllGlobals();
  });

  it("does not turn a task you stopped meanwhile into 'failed' when the delivery fails late", async () => {
    const store = new AgentStore(null);
    store.upsertAgent({ id: "max", name: "Max", webhookUrl: "http://agent.invalid/hook" });
    const task = store.createTask("max", "Langsam");
    let reject!: (e: Error) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((_, r) => (reject = r))));

    const delivery = deliverToAgent(store, store.getAgent("max")!, task, "task", "Langsam");
    store.updateTask(task.id, { status: "stopped" });
    reject(new Error("timeout"));
    await delivery;

    expect(store.getTask(task.id)!.status).toBe("stopped");
  });

  it("does not fail a task that was stopped and started again before the old delivery failed", async () => {
    const store = new AgentStore(null);
    store.upsertAgent({ id: "max", name: "Max", webhookUrl: "http://agent.invalid/hook" });
    const task = store.createTask("max", "Neustart");
    let reject!: (e: Error) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((_, r) => (reject = r))));

    const delivery = deliverToAgent(store, store.getAgent("max")!, task, "task", "Neustart");
    store.updateTask(task.id, { status: "stopped" });
    store.updateTask(task.id, { status: "running" }); // e.g. a follow-up restarted it
    reject(new Error("timeout"));
    await delivery;

    expect(store.getTask(task.id)!.status).toBe("running");
  });

  it("still marks a running task as failed when its delivery fails", async () => {
    const store = new AgentStore(null);
    store.upsertAgent({ id: "max", name: "Max", webhookUrl: "http://agent.invalid/hook" });
    const task = store.createTask("max", "Kaputt");
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))));
    await deliverToAgent(store, store.getAgent("max")!, task, "task", "Kaputt");
    expect(store.getTask(task.id)!.status).toBe("failed");
  });

  it("outside demo mode, an agent without webhook gets no fake reply", async () => {
    env.agents.inboundToken = "echter-betrieb";
    vi.useFakeTimers();
    try {
      const store = new AgentStore(null);
      store.upsertAgent({ id: "max", name: "Max" });
      const task = store.createTask("max", "Hallo");
      await deliverToAgent(store, store.getAgent("max")!, task, "message", "Noch was");
      vi.runAllTimers();
      const msgs = store.listMessages(task.id);
      expect(msgs.some((m) => m.from === "agent")).toBe(false);
      expect(msgs.some((m) => m.from === "system" && /keine webhookUrl/.test(m.text))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
