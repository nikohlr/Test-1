import { Router, type NextFunction, type Request, type Response } from "express";
import { z, ZodError } from "zod";
import { env, isAgentsDemoMode } from "../config/env";
import { getAgentStore } from "../agents";
import { AgentStoreError } from "../agents/agentStore";
import { deliverToAgent } from "../agents/agentGateway";
import { loginHandler, logoutHandler, requireInboundToken, requireTerminalAccess, terminalAccess } from "../agents/access";
import type { AgentSnapshot, SequencedEvent } from "../agents/types";

export const agentsRouter = Router();

// --- Login (open) --------------------------------------------------------------

// Tells the terminal whether it may load, needs the access code, or is local-only.
agentsRouter.get("/session", (req, res) => {
  res.json({ access: terminalAccess(req), loginEnabled: !!env.agents.terminalToken, standalone: env.agents.standalone });
});
agentsRouter.post("/login", loginHandler);
agentsRouter.post("/logout", logoutHandler);

// --- Terminal (browser) endpoints: all behind the access check ------------------

const terminal = Router();

terminal.get("/", (_req, res) => {
  const store = getAgentStore();
  const snapshot: AgentSnapshot = {
    agents: store.listAgents(),
    tasks: store.listTasks(),
    questions: store.listQuestions(),
    demoMode: isAgentsDemoMode(),
    seq: store.seq,
  };
  res.json(snapshot);
});

// Live updates for every open terminal (laptop, PC, phone) via Server-Sent Events.
terminal.get("/stream", (req, res) => {
  const store = getAgentStore();
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  res.write("retry: 3000\n\n");

  const onEvent = (event: SequencedEvent) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
  store.on("event", onEvent);
  req.on("close", () => {
    clearInterval(heartbeat);
    store.off("event", onEvent);
  });
});

const textSchema = z.object({ text: z.string().trim().min(1).max(8000) });

// New Auftrag for an agent.
terminal.post("/:agentId/tasks", (req, res) => {
  const { text } = textSchema.parse(req.body);
  const store = getAgentStore();
  const agent = store.getAgent(req.params.agentId);
  if (!agent) return res.status(404).json({ error: "Agent nicht gefunden" });
  const task = store.createTask(agent.id, text);
  void deliverToAgent(store, agent, task, "task", text);
  res.status(201).json(task);
});

terminal.get("/tasks/:taskId/messages", (req, res) => {
  const store = getAgentStore();
  if (!store.getTask(req.params.taskId)) return res.status(404).json({ error: "Auftrag nicht gefunden" });
  res.json({ seq: store.seq, messages: store.listMessages(req.params.taskId) });
});

// Follow-up inside a task. If exactly one question is open, the text answers it.
terminal.post("/tasks/:taskId/messages", (req, res) => {
  const { text } = textSchema.parse(req.body);
  const store = getAgentStore();
  const task = store.getTask(req.params.taskId);
  if (!task) return res.status(404).json({ error: "Auftrag nicht gefunden" });
  const agent = store.getAgent(task.agentId)!;
  const open = store.openQuestions({ taskId: task.id });
  if (open.length === 1) {
    store.answerQuestion(open[0].id, text);
    void deliverToAgent(store, agent, task, "answer", text, open[0].id);
    return res.status(201).json({ answered: open[0].id });
  }
  if (!agent.followUps) {
    throw new AgentStoreError(409, `${agent.name} nimmt keine Ergänzungen an. Bitte einen neuen Auftrag anlegen.`);
  }
  const message = store.addMessage(task.id, "user", text);
  if (task.status !== "running" && task.status !== "waiting") store.updateTask(task.id, { status: "running" });
  void deliverToAgent(store, agent, task, "message", text);
  res.status(201).json(message);
});

terminal.post("/questions/:questionId/answer", (req, res) => {
  const { answer } = z.object({ answer: z.string().trim().min(1).max(4000) }).parse(req.body);
  const store = getAgentStore();
  const question = store.answerQuestion(req.params.questionId, answer);
  const task = store.getTask(question.taskId)!;
  void deliverToAgent(store, store.getAgent(question.agentId)!, task, "answer", answer, question.id);
  res.json(question);
});

terminal.post("/tasks/:taskId/stop", (req, res) => {
  const store = getAgentStore();
  const task = store.getTask(req.params.taskId);
  if (!task) return res.status(404).json({ error: "Auftrag nicht gefunden" });
  const agent = store.getAgent(task.agentId)!;
  if (task.status !== "running" && task.status !== "waiting") throw new AgentStoreError(409, "Auftrag läuft nicht mehr");
  if (agent.stopWhen === "never" || (agent.stopWhen === "waiting" && task.status !== "waiting")) {
    throw new AgentStoreError(409, `${agent.name} kann diesen Auftrag nicht stoppen, solange er läuft.`);
  }
  const updated = store.updateTask(task.id, { status: "stopped" });
  store.addMessage(task.id, "system", "Von dir gestoppt.");
  void deliverToAgent(store, agent, task, "stop", "stop");
  res.json(updated);
});

terminal.post("/tasks/:taskId/archive", (req, res) => {
  const store = getAgentStore();
  res.json(store.updateTask(req.params.taskId, { archived: true }));
});

// --- Inbound endpoint for the real agents ------------------------------------
// One endpoint, several event types, so an n8n workflow or any script can
// report with a single HTTP request node.

const id = z.string().min(1).max(200);
const httpUrl = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), "Nur http(s)-Adressen");
const inboundSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("register"),
    agentId: id,
    name: z.string().min(1),
    role: z.string().optional(),
    isLead: z.boolean().optional(),
    webhookUrl: httpUrl.nullable().optional(),
    avatarUrl: httpUrl.nullable().optional(),
    stopWhen: z.enum(["any", "waiting", "never"]).optional(),
    followUps: z.boolean().optional(),
  }),
  z.object({ type: z.literal("status"), agentId: id, status: z.enum(["idle", "working", "waiting", "error", "offline"]) }),
  z.object({
    type: z.literal("task"),
    agentId: id,
    taskId: id.optional(),
    title: z.string().optional(),
    instruction: z.string().optional(),
    status: z.enum(["running", "waiting", "done", "stopped", "failed"]).optional(),
    /** When the task really started / ended (e.g. taken over from another task system). */
    createdAt: z.string().datetime({ offset: true }).optional(),
    finishedAt: z.string().datetime({ offset: true }).optional(),
  }),
  z.object({ type: z.literal("step"), agentId: id, taskId: id.optional(), text: z.string().min(1) }),
  z.object({ type: z.literal("progress"), agentId: id, taskId: id.optional(), text: z.string().min(1) }),
  z.object({ type: z.literal("message"), agentId: id, taskId: id.optional(), text: z.string().min(1) }),
  z.object({ type: z.literal("resolve"), agentId: id, taskId: id, note: z.string().max(500).optional() }),
  z.object({
    type: z.literal("question"),
    agentId: id,
    taskId: id.optional(),
    text: z.string().min(1),
    options: z.array(z.string()).max(6).optional(),
  }),
]);

agentsRouter.post("/inbound", requireInboundToken, (req, res) => {
  const event = inboundSchema.parse(req.body);
  const store = getAgentStore();

  if (event.type === "register") {
    const { agentId, type: _t, ...rest } = event;
    return res.json(store.upsertAgent({ id: agentId, ...rest }));
  }
  if (!store.getAgent(event.agentId)) throw new AgentStoreError(404, `Agent "${event.agentId}" nicht gefunden – erst "register" senden`);
  if (event.type === "status") return res.json(store.setAgentStatus(event.agentId, event.status));

  // An explicit taskId must belong to the reporting agent; never touch another agent's Auftrag.
  const existing = event.taskId ? store.getTask(event.taskId) : undefined;
  if (existing && existing.agentId !== event.agentId) {
    throw new AgentStoreError(409, `Auftrag "${event.taskId}" gehört nicht zu Agent "${event.agentId}"`);
  }

  if (event.type === "task") {
    if (!existing) {
      const task = store.createTask(event.agentId, event.instruction ?? event.title ?? "Auftrag", {
        id: event.taskId,
        title: event.title,
        createdAt: event.createdAt,
      });
      return res.json(
        event.status && event.status !== "running" ? store.updateTask(task.id, { status: event.status, finishedAt: event.finishedAt }) : task
      );
    }
    return res.json(store.updateTask(existing.id, { title: event.title, status: event.status, finishedAt: event.finishedAt }));
  }

  // Closing questions only makes sense for a task that exists.
  if (event.type === "resolve" && !existing) throw new AgentStoreError(404, `Auftrag "${event.taskId}" nicht gefunden`);

  // step / progress / message / question: an unknown taskId opens exactly that task;
  // without taskId fall back to the agent's latest active task, or open a new one.
  const fallbackTitle = event.type === "question" ? "Rückfrage" : "Meldung";
  const task = event.taskId
    ? existing ?? store.createTask(event.agentId, fallbackTitle, { id: event.taskId })
    : store.latestActiveTask(event.agentId) ?? store.createTask(event.agentId, fallbackTitle);

  switch (event.type) {
    case "resolve":
      return res.json(store.resolveQuestions(task.id, event.note));
    case "step":
      return res.json(store.updateTask(task.id, { step: event.text }));
    case "progress":
      return res.json(store.addMessage(task.id, "agent", event.text, { append: true }));
    case "message":
      return res.json(store.addMessage(task.id, "agent", event.text));
    case "question":
      return res.json(store.askQuestion(task.id, event.text, event.options));
  }
});

agentsRouter.use(requireTerminalAccess, terminal);

// Local error mapping so validation/store errors become 4xx instead of 500.
agentsRouter.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof ZodError) return res.status(400).json({ error: "Ungültige Eingabe", details: err.issues });
  if (err instanceof AgentStoreError) return res.status(err.status).json({ error: err.message });
  next(err);
});
