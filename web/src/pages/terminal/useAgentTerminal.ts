import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api/client";

export type AgentStatus = "idle" | "working" | "waiting" | "error" | "offline";
export type TaskStatus = "running" | "waiting" | "done" | "stopped" | "failed";

export interface Agent {
  id: string;
  name: string;
  role: string;
  isLead: boolean;
  status: AgentStatus;
  currentTask: string | null;
  webhookUrl: string | null;
  avatarUrl: string | null;
  lastActivityAt: string;
  stopWhen: "any" | "waiting" | "never";
  followUps: boolean;
}

export interface AgentTask {
  id: string;
  agentId: string;
  title: string;
  instruction: string;
  status: TaskStatus;
  stepCount: number;
  currentStep: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface AgentMessage {
  id: string;
  agentId: string;
  taskId: string;
  from: "user" | "agent" | "system";
  text: string;
  createdAt: string;
  questionId?: string;
}

export interface AgentQuestion {
  id: string;
  agentId: string;
  taskId: string;
  text: string;
  options: string[];
  status: "open" | "answered";
  answer: string | null;
  createdAt: string;
}

type AgentEvent = (
  | { type: "agent"; agent: Agent }
  | { type: "agentRemoved"; agentId: string }
  | { type: "task"; task: AgentTask }
  | { type: "message"; message: AgentMessage }
  | { type: "question"; question: AgentQuestion }
) & { seq: number };

interface Snapshot {
  agents: Agent[];
  tasks: AgentTask[];
  questions: AgentQuestion[];
  demoMode: boolean;
  seq: number;
}

/** checking → ok, or the server wants the access code / only allows this machine. */
export type TerminalAccess = "checking" | "ok" | "login_required" | "local_only" | "offline";

const sortAgents = (list: Agent[]) => list.sort((a, b) => Number(b.isLead) - Number(a.isLead) || a.name.localeCompare(b.name));
const upsert = <T extends { id: string }>(list: T[], item: T) =>
  list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];

// Every write carries this header; the server rejects writes without it (blocks cross-site POSTs).
const WRITE_HEADERS = { "x-agents-client": "terminal" };
const post = <T,>(path: string, body?: unknown) => api.post<T>(path, body, WRITE_HEADERS);

/** How many recent events are kept to replay over a snapshot that was answered before them. */
const RECENT_EVENTS = 2000;

/**
 * Loads the snapshot once, then keeps everything live via Server-Sent Events.
 * Messages are loaded per visible task and kept in sync from the stream.
 *
 * Snapshots and message lists are fetched while events keep streaming in. Each
 * response carries the server's event number (seq) at the time it was built;
 * events with a higher number are replayed on top, so a slow response can never
 * wipe out a newer live update.
 */
export function useAgentTerminal() {
  const [access, setAccess] = useState<TerminalAccess>("checking");
  const [loginEnabled, setLoginEnabled] = useState(false);
  const [standalone, setStandalone] = useState(false);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [questions, setQuestions] = useState<AgentQuestion[]>([]);
  const [messages, setMessages] = useState<Record<string, AgentMessage[]>>({});
  const [demoMode, setDemoMode] = useState(false);
  const [connected, setConnected] = useState(false);
  const loadedTasks = useRef(new Set<string>());
  const recent = useRef<AgentEvent[]>([]);
  // Bumped on every new stream connection; responses requested under an older one are dropped.
  const generation = useRef(0);
  const onQuestionRef = useRef<((q: AgentQuestion) => void) | null>(null);

  const applyEvent = useCallback((event: AgentEvent, notify: boolean) => {
    switch (event.type) {
      case "agent":
        setAgents((list) => sortAgents(upsert(list, event.agent)));
        break;
      case "agentRemoved":
        setAgents((list) => list.filter((a) => a.id !== event.agentId));
        break;
      case "task":
        setTasks((list) => upsert(list, event.task));
        break;
      case "question":
        setQuestions((list) => upsert(list, event.question));
        if (notify && event.question.status === "open") onQuestionRef.current?.(event.question);
        break;
      case "message": {
        const msg = event.message;
        setMessages((m) => ({ ...m, [msg.taskId]: upsert(m[msg.taskId] ?? [], msg) }));
        break;
      }
    }
  }, []);

  const replayAfter = useCallback(
    (seq: number, only?: (e: AgentEvent) => boolean) => {
      for (const e of recent.current) if (e.seq > seq && (!only || only(e))) applyEvent(e, false);
    },
    [applyEvent]
  );

  const checkSession = useCallback(async () => {
    try {
      const s = await api.get<{ access: "local" | "session" | "login_required" | "local_only"; loginEnabled: boolean; standalone?: boolean }>(
        "/agents/session"
      );
      setLoginEnabled(s.loginEnabled);
      setStandalone(!!s.standalone);
      setAccess(s.access === "local" || s.access === "session" ? "ok" : s.access);
    } catch {
      setAccess("offline");
    }
  }, []);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  // Server not reachable: keep checking, the stream reconnects as soon as it is back.
  useEffect(() => {
    if (access !== "offline") return;
    const timer = setInterval(() => void checkSession(), 3000);
    return () => clearInterval(timer);
  }, [access, checkSession]);

  const loadMessages = useCallback(
    async function load(taskId: string, force = false): Promise<void> {
      if (loadedTasks.current.has(taskId) && !force) return;
      loadedTasks.current.add(taskId);
      const gen = generation.current;
      const res = await api.get<{ seq: number; messages: AgentMessage[] }>(`/agents/tasks/${taskId}/messages`).catch(() => null);
      if (gen !== generation.current) return; // the reconnect reloads this list itself
      if (!res) {
        loadedTasks.current.delete(taskId);
        setTimeout(() => void load(taskId), 3000); // the panel asks only once, so retry here
        return;
      }
      setMessages((m) => ({ ...m, [taskId]: res.messages }));
      replayAfter(res.seq, (e) => e.type === "message" && e.message.taskId === taskId);
    },
    [replayAfter]
  );

  const loadSnapshot = useCallback(async () => {
    const gen = generation.current;
    const snap = await api.get<Snapshot>("/agents");
    if (gen !== generation.current) return; // a newer connection loads its own snapshot
    setAgents(sortAgents(snap.agents));
    setTasks(snap.tasks);
    setQuestions(snap.questions);
    setDemoMode(snap.demoMode);
    replayAfter(snap.seq, (e) => e.type !== "message");
    // Refresh the timelines that are already on screen (we may have missed events while offline).
    loadedTasks.current.forEach((id) => void loadMessages(id, true));
  }, [loadMessages, replayAfter]);

  useEffect(() => {
    if (access !== "ok") return;
    let cancelled = false;
    const source = new EventSource("/api/agents/stream");
    source.onopen = () => {
      // New connection: everything before it is covered by the snapshot we load now.
      generation.current += 1;
      recent.current = [];
      setConnected(true);
      loadSnapshot().catch(() => void checkSession());
    };
    source.onerror = () => {
      setConnected(false);
      // Could be a lost network or an expired login; the session check tells which.
      void checkSession();
    };
    source.onmessage = (e) => {
      if (cancelled) return;
      const event = JSON.parse(e.data) as AgentEvent;
      recent.current.push(event);
      if (recent.current.length > RECENT_EVENTS) recent.current.splice(0, recent.current.length - RECENT_EVENTS);
      applyEvent(event, true);
    };
    return () => {
      cancelled = true;
      source.close();
    };
  }, [access, applyEvent, checkSession, loadSnapshot]);

  return {
    access,
    loginEnabled,
    standalone,
    login: async (code: string) => {
      await post("/agents/login", { code });
      await checkSession();
    },
    agents,
    tasks: tasks.filter((t) => !t.archived),
    questions,
    openQuestions: questions.filter((q) => q.status === "open"),
    messages,
    demoMode,
    connected,
    loadMessages,
    createTask: (agentId: string, text: string) => post<AgentTask>(`/agents/${agentId}/tasks`, { text }),
    sendToTask: (taskId: string, text: string) => post(`/agents/tasks/${taskId}/messages`, { text }),
    answerQuestion: (questionId: string, answer: string) => post(`/agents/questions/${questionId}/answer`, { answer }),
    stopTask: (taskId: string) => post(`/agents/tasks/${taskId}/stop`),
    archiveTask: (taskId: string) => post(`/agents/tasks/${taskId}/archive`),
    onQuestion: (fn: (q: AgentQuestion) => void) => {
      onQuestionRef.current = fn;
    },
  };
}
