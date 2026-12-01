import { expect, test } from "bun:test"
import { denied } from "../src/permissions.ts"
import type { Message } from "../src/transcript.ts"
import { Agents, codeModeCall, directCall, MARKER_KEY, markerOf, parseModel, slug, uniqueName, type Action, type Call, type Delivery, type Host, type ModelRef, type SessionInfo, type ToolCall } from "../src/agents.ts"

const PROJECTS: Record<string, string> = { "/work": "prj_work", "/other": "prj_other" }

const say = (text: string) => ({ text })

const call = (sessionID: string, agent = "build"): ToolCall => ({ sessionID, agent, messageID: "msg_1", id: "call_1" })

/** A permission rule as OpenCode matches it: the last rule whose action and resource patterns match wins. */
type Rule = { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" }

const BASE_POLICY: Rule[] = [{ action: "*", resource: "*", effect: "allow" }]

const matches = (pattern: string, value: string) =>
  new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(value)

/** Fails the way OpenCode does: a deny rejects with a tagged Tool.Error carrying the reason. */
function evaluate(rules: Record<string, Rule[]>, input: ToolCall, action: Action, resource: string): Promise<void> {
  const policy = [...BASE_POLICY, ...(rules[input.agent] ?? [])]
  const rule = policy.findLast((rule) => matches(rule.action, action) && matches(rule.resource, resource))

  if (rule?.effect === "deny") return Promise.reject({ _tag: "Tool.Error", message: `Denied by rule ${action}:${rule.resource}` })

  return Promise.resolve()
}

/** Agents with a configured model; the rest name none. */
const AGENT_MODELS: Record<string, ModelRef> = { worker: { providerID: "anthropic", id: "claude-opus-5-5", variant: "low" } }

/** An in-memory OpenCode. Sessions belong to the project of their directory; prompts are recorded, and `reply` answers one. */
function harness(files: Record<string, string> = {}, calls: Call = directCall, rules: Record<string, Rule[]> = {}) {
  const sessions = new Map<string, SessionInfo>([
    ["ses_root", { id: "ses_root", projectID: "prj_work", title: "Fix the login bug", location: { directory: "/work" } }],
    ["ses_away", { id: "ses_away", projectID: "prj_other", title: "Elsewhere", location: { directory: "/other" } }],
  ])
  const messages = new Map<string, Message[]>()
  const prompts: Array<{ sessionID: string; text: string; delivery: Delivery; from: string }> = []
  const interrupted: string[] = []
  const checks: Array<{ sessionID: string; agent: string; action: Action; resource: string }> = []
  const lookups: Array<{ agent: string; directory: string }> = []
  let next = 0

  const host: Host = {
    create: async (input) => {
      // Let concurrent spawns interleave, as real calls would.
      await new Promise((resolve) => setTimeout(resolve, 0))

      const id = `ses_${next++}`
      const info: SessionInfo = {
        id,
        projectID: PROJECTS[input.directory] ?? `prj_${input.directory}`,
        title: input.title,
        agent: input.agent,
        model: input.model,
        metadata: { [MARKER_KEY]: input.marker },
        location: { directory: input.directory },
      }

      sessions.set(id, info)

      return info
    },
    rename: async (sessionID, marker) => {
      const info = sessions.get(sessionID)!

      sessions.set(sessionID, { ...info, title: marker.name, metadata: { [MARKER_KEY]: marker } })
    },
    get: async (id) => sessions.get(id) ?? Promise.reject(new Error(`Session ${id} not found`)),
    sessions: async (projectID) => [...sessions.values()].filter((info) => projectID === undefined || info.projectID === projectID),
    prompt: async (input) => {
      prompts.push(input)
      messages.set(input.sessionID, [...(messages.get(input.sessionID) ?? []), { id: `m${next++}`, type: "user", text: input.text }])
    },
    context: async (sessionID) => messages.get(sessionID) ?? [],
    interrupt: async (sessionID) => {
      interrupted.push(sessionID)
    },
    remove: async (sessionID) => {
      sessions.delete(sessionID)
    },
    switchAgent: async (sessionID, agent) => {
      sessions.set(sessionID, { ...sessions.get(sessionID)!, agent })
    },
    switchModel: async (sessionID, model) => {
      sessions.set(sessionID, { ...sessions.get(sessionID)!, model })
    },
    defaultAgent: async () => "build",
    agentModel: async (agent, directory) => {
      lookups.push({ agent, directory })

      if (agent === "ghost") throw new Error("Agent ghost not found")

      return AGENT_MODELS[agent]
    },
    assert: async (input, action, resource) => {
      checks.push({ sessionID: input.sessionID, agent: input.agent, action, resource })
      await evaluate(rules, input, action, resource).catch((error: unknown) => Promise.reject(denied(error, action, resource)))
    },
    readText: async (path) => files[path] ?? Promise.reject(new Error("ENOENT: no such file or directory")),
  }

  const reply = (sessionID: string, text: string) => {
    messages.get(sessionID)?.push({ id: `a${next++}`, type: "assistant", content: [{ type: "text", text }] }, { id: `i${next++}`, type: "idle" })
  }
  const named = (name: string) => [...sessions.values()].find((info) => markerOf(info)?.name === name)!

  return { agents: new Agents(host, calls), sessions, prompts, interrupted, checks, lookups, reply, named }
}

test("spawn creates a top-level agent session and returns without waiting", async () => {
  const { agents, prompts, named } = harness()

  const out = await agents.spawn(call("ses_root"), { prompt: say("map the repo"), agent: "explore", model: "anthropic/claude-haiku-5-5" })
  const agent = named("explore")

  expect(out).toContain('Spawned agent "explore" (explore, anthropic/claude-haiku-5-5')
  expect(out).toContain("messages you back with agents_send")
  expect(agent).not.toHaveProperty("parentID")
  expect(agent.metadata?.[MARKER_KEY]).toEqual({ name: "explore", spawnedBy: "ses_root" })
  expect(agent.location.directory).toBe("/work")
  expect(prompts).toEqual([{ sessionID: agent.id, text: expect.stringContaining("map the repo"), delivery: "steer", from: "ses_root" }])
})

test("spawn without a model runs the agent's configured model and variant", async () => {
  const { agents, named, lookups } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("go"), agent: "worker" })

  expect(named("worker").model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5", variant: "low" })
  expect(lookups).toEqual([{ agent: "worker", directory: "/work" }])
})

test("an explicit model wins over the agent's model", async () => {
  const { agents, named, lookups } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("go"), agent: "worker", model: "openai/gpt-6#high" })

  expect(named("worker").model).toEqual({ providerID: "openai", id: "gpt-6", variant: "high" })
  expect(lookups).toEqual([])
})

test("an agent without a model gets none, so OpenCode picks its fallback", async () => {
  const { agents, named } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("go"), agent: "plan" })

  expect(named("plan").model).toBeUndefined()
})

test("the agent's model is looked up in the directory the agent runs in", async () => {
  const { agents, lookups } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("go"), agent: "worker", directory: "/other" })

  expect(lookups).toEqual([{ agent: "worker", directory: "/other" }])
})

test("a failed model lookup still spawns the agent, without a model", async () => {
  const { agents, named } = harness()

  expect(await agents.spawn(call("ses_root"), { prompt: say("go"), agent: "ghost" })).toStartWith('Spawned agent "ghost"')
  expect(named("ghost").model).toBeUndefined()
})

test("every message names its sender and how to reply", async () => {
  const { agents, prompts, named } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("review src/auth"), name: "reviewer" })
  await agents.send(named("reviewer").id, { to: "ses_root", message: say("Found two issues."), delivery: "queue" })

  const [first, answer] = prompts
  const reviewer = named("reviewer").id

  expect(first?.text).toStartWith('[opencode-agents] This message is from session "Fix the login bug" (ses_root), not from the user.')
  expect(first?.text).toContain('calling agents_send with to: "ses_root"')
  expect(first?.text).toEndWith("\n\nreview src/auth")
  expect(answer).toEqual({ sessionID: "ses_root", text: expect.stringContaining(`agent "reviewer" (build, ${reviewer})`), delivery: "queue", from: reviewer })
})

test("in Code Mode, messages and results name the Code Mode calls", async () => {
  const { agents, prompts } = harness({}, codeModeCall)

  expect(await agents.spawn(call("ses_root"), { prompt: say("go"), name: "w" })).toContain("messages you back with tools.agents.send in execute")
  expect(prompts[0]?.text).toContain('calling tools.agents.send in execute with to: "ses_root"')
  await expect(agents.send("ses_root", { to: "nobody", message: say("hi"), delivery: "steer" })).rejects.toThrow('Call tools.agents.list in execute with scope: "global"')
})

test("a message can be loaded from a file, relative to the sender, after any text", async () => {
  const { agents, prompts } = harness({ "/work/plans/task.md": "# Task\n\nShip it.", "/abs/notes.md": "notes" })

  await agents.spawn(call("ses_root"), { prompt: { file: "plans/task.md" }, name: "w" })
  await agents.send("ses_root", { to: "w", message: { text: "Also read these:", file: "/abs/notes.md" }, delivery: "steer" })

  expect(prompts[0]?.text).toEndWith("\n\n# Task\n\nShip it.")
  expect(prompts[1]?.text).toEndWith("\n\nAlso read these:\n\nnotes")
})

test("a missing message, file, or file content is an error and spawns nothing", async () => {
  const { agents, sessions } = harness({ "/work/empty.md": "  \n" })

  await expect(agents.spawn(call("ses_root"), { prompt: {} })).rejects.toThrow("Give the message text, a file to load it from, or both.")
  await expect(agents.spawn(call("ses_root"), { prompt: { file: "missing.md" } })).rejects.toThrow("Cannot read the message file /work/missing.md: ENOENT")
  await expect(agents.send("ses_root", { to: "ses_away", message: { file: "empty.md" }, delivery: "steer" })).rejects.toThrow("The message file /work/empty.md is empty.")
  expect(sessions.size).toBe(2)
})

test("names are unique within a project but may repeat across projects", async () => {
  const { agents, sessions } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("a"), agent: "build" })
  await agents.spawn(call("ses_root"), { prompt: say("b"), agent: "build" })
  await agents.spawn(call("ses_root"), { prompt: say("c"), agent: "build", directory: "../other" })

  const names = [...sessions.values()].flatMap((info) => {
    const marker = markerOf(info)

    return marker ? [`${info.projectID}:${marker.name}:${info.title}`] : []
  })

  expect(names).toEqual(["prj_work:build:build", "prj_work:build-2:build-2", "prj_other:build:build"])
})

test("concurrent spawns of one name still get distinct names", async () => {
  const { agents, sessions } = harness()

  await Promise.all([1, 2, 3].map((index) => agents.spawn(call("ses_root"), { prompt: say(`task ${index}`), name: "worker" })))

  expect([...sessions.values()].flatMap((info) => markerOf(info)?.name ?? []).sort()).toEqual(["worker", "worker-2", "worker-3"])
})

test("a name resolves in this project first, then in a single other project", async () => {
  const { agents, prompts, named } = harness()

  await agents.spawn(call("ses_away"), { prompt: say("a"), name: "remote" })
  await agents.send("ses_root", { to: "Remote", message: say("hello"), delivery: "steer" })

  expect(prompts.at(-1)?.sessionID).toBe(named("remote").id)

  await agents.spawn(call("ses_root"), { prompt: say("b"), name: "remote" })
  await agents.send("ses_root", { to: "remote", message: say("hi"), delivery: "steer" })

  expect(prompts.at(-1)?.sessionID).not.toBe(named("remote").id)
})

/** A subagent session: OpenCode copies its parent's metadata, so only parentID marks it as a child. */
const child = (id: string, parentID: string, name: string): SessionInfo => ({
  id,
  projectID: "prj_work",
  parentID,
  title: "Review the change",
  agent: "explore",
  metadata: { [MARKER_KEY]: { name, spawnedBy: "ses_root" } },
  location: { directory: "/work" },
})

test("subagent sessions that inherit a marker are not agents and do not reserve names", async () => {
  const { agents, sessions, prompts } = harness()

  sessions.set("ses_child", child("ses_child", "ses_root", "lead"))

  const out = await agents.spawn(call("ses_root"), { prompt: say("go"), name: "lead" })
  const lead = [...sessions.values()].find((info) => info.id !== "ses_child" && markerOf(info)?.name === "lead")!

  expect(out).toContain('Address it as "lead"')
  expect(await agents.list("ses_root", "project")).not.toContain("ses_child")
  await agents.send("ses_root", { to: "lead", message: say("hello"), delivery: "steer" })
  expect(prompts.at(-1)?.sessionID).toBe(lead.id)
})

test("a name with spaces and capitals resolves to the slug it was stored as", async () => {
  const { agents, named } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("go"), name: "Atelier Supervisor 2" })

  const supervisor = named("atelier-supervisor-2").id

  await agents.send("ses_root", { to: "Atelier Supervisor 2", message: say("hello"), delivery: "steer" })
  expect(await agents.adopt(call("ses_away"), { session: "Atelier Supervisor 2" })).toContain('Adopted agent "atelier-supervisor-2"')
  expect(await agents.read("ses_away", { from: "Atelier Supervisor 2", messages: 0 })).toContain("is working")
  expect(markerOf(named("atelier-supervisor-2"))?.spawnedBy).toBe("ses_away")
  expect(named("atelier-supervisor-2").id).toBe(supervisor)
})

test("two top-level agents sharing a name are an error, not a silent pick", async () => {
  const { agents, sessions } = harness()
  const twin = (id: string): SessionInfo => ({
    id,
    projectID: "prj_work",
    title: id,
    agent: "build",
    metadata: { [MARKER_KEY]: { name: "twin", spawnedBy: "ses_root" } },
    location: { directory: "/work" },
  })

  sessions.set("ses_twin_a", twin("ses_twin_a"))
  sessions.set("ses_twin_b", twin("ses_twin_b"))

  await expect(agents.send("ses_root", { to: "twin", message: say("hi"), delivery: "steer" })).rejects.toThrow('Several agents in this project are named "twin"')
})

test("adopting a subagent session by ID is refused and leaves it unchanged", async () => {
  const { agents, sessions } = harness()

  sessions.set("ses_child", child("ses_child", "ses_root", "lead"))

  await expect(agents.adopt(call("ses_root"), { session: "ses_child" })).rejects.toThrow("is a subagent of ses_root, not a top-level session")
  expect(markerOf(sessions.get("ses_child")!)).toEqual({ name: "lead", spawnedBy: "ses_root" })
})

test("an ambiguous or unknown name is an error that says what to do", async () => {
  const { agents } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("a"), name: "twin" })

  await expect(agents.send("ses_0", { to: "nobody", message: say("hi"), delivery: "steer" })).rejects.toThrow('Agents in this project: "twin"')

  await agents.spawn(call("ses_away"), { prompt: say("b"), name: "solo" })
  await agents.spawn(call("ses_away"), { prompt: say("c"), directory: "/elsewhere", name: "solo" })

  await expect(agents.send("ses_root", { to: "solo", message: say("hi"), delivery: "steer" })).rejects.toThrow("Address one by its session ID")
})

test("any session can be messaged by ID, but not the caller itself", async () => {
  const { agents, prompts } = harness()

  expect(await agents.send("ses_root", { to: "ses_away", message: say("hello"), delivery: "steer" })).toContain('Sent to session "Elsewhere" (ses_away)')
  expect(prompts.at(-1)?.sessionID).toBe("ses_away")
  await expect(agents.send("ses_root", { to: "ses_root", message: say("me"), delivery: "steer" })).rejects.toThrow("That is this session")
  await expect(agents.send("ses_root", { to: "ses_missing", message: say("?"), delivery: "steer" })).rejects.toThrow("No session ses_missing exists.")
})

test("read reports status and the latest reply, or a transcript, without waiting", async () => {
  const { agents, reply, named } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("hi"), name: "w" })

  expect(await agents.read("ses_root", { from: "w", messages: 0 })).toContain("is working.")

  reply(named("w").id, "done: 3 files")

  expect(await agents.read("ses_root", { from: "w", messages: 0 })).toEndWith("is idle. Its latest reply:\n\ndone: 3 files")
  expect(await agents.read("ses_root", { from: "w", messages: 5 })).toContain("assistant: done: 3 files")
})

test("list covers this project by default and every project when global", async () => {
  const { agents, reply, named } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("a"), name: "mine" })
  await agents.spawn(call("ses_away"), { prompt: say("b"), name: "theirs" })
  reply(named("mine").id, "ok")

  const project = await agents.list("ses_root", "project")

  expect(project).toContain('"mine"')
  expect(project).toContain("idle, owned by you")
  expect(project).not.toContain('"theirs"')

  const global = await agents.list("ses_root", "global")

  expect(global).toContain('"theirs"')
  expect(global).toContain("running, in /other")
  expect(await agents.list(named("mine").id, "project")).toContain("this session")
  expect(await harness().agents.list("ses_root", "project")).toContain('Use scope: "global"')
})

test("only an agent's owner can stop or remove it", async () => {
  const { agents, sessions, interrupted, named } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("a"), name: "alice" })
  await agents.spawn(call("ses_root"), { prompt: say("b"), name: "bob" })

  const bob = named("bob")

  await expect(agents.stop(named("alice").id, { name: "bob", remove: true })).rejects.toThrow("Only the session that spawned or adopted an agent")
  await expect(agents.stop("ses_root", { name: "ses_away", remove: false })).rejects.toThrow("is not owned by this session")

  expect(await agents.stop("ses_root", { name: "bob", remove: false })).toContain("Interrupted")
  expect(interrupted).toEqual([bob.id])
  expect(await agents.stop("ses_root", { name: bob.id, remove: true })).toContain("Removed")
  expect(sessions.has(bob.id)).toBe(false)
})

const WORKER: Rule[] = [
  { action: "agents_spawn", resource: "*", effect: "deny" },
  { action: "agents_adopt", resource: "*", effect: "deny" },
]

test("spawn checks agents_spawn on the agent it runs, the default agent when none is given", async () => {
  const { agents, checks, named } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("a"), agent: "explore" })
  await agents.spawn(call("ses_root"), { prompt: say("b") })

  expect(checks).toEqual([
    { sessionID: "ses_root", agent: "build", action: "agents_spawn", resource: "explore" },
    { sessionID: "ses_root", agent: "build", action: "agents_spawn", resource: "build" },
  ])
  expect(named("build").agent).toBe("build")
})

test("an agent whose rules deny agents_spawn cannot spawn, and nothing is created", async () => {
  const { agents, sessions, prompts } = harness({}, directCall, { worker: WORKER })

  await expect(agents.spawn(call("ses_root", "worker"), { prompt: say("a"), agent: "explore" })).rejects.toThrow(
    'Permission denied: agents_spawn on "explore".',
  )
  await expect(agents.spawn(call("ses_root", "worker"), { prompt: say("a") })).rejects.toThrow('A rule { action: "agents_spawn", resource: "build" or a pattern matching it such as "*", effect: "deny" } applies')
  expect(sessions.size).toBe(2)
  expect(prompts).toEqual([])
})

test("a narrower rule can allow spawning one agent while denying the rest", async () => {
  const rules = { lead: [{ action: "agents_spawn", resource: "*", effect: "deny" as const }, { action: "agents_spawn", resource: "explore", effect: "allow" as const }] }
  const { agents } = harness({}, directCall, rules)

  expect(await agents.spawn(call("ses_root", "lead"), { prompt: say("a"), agent: "explore" })).toContain("Spawned")
  await expect(agents.spawn(call("ses_root", "lead"), { prompt: say("b"), agent: "build" })).rejects.toThrow("Permission denied")
})

test("adopt marks a session as an agent the caller owns and switches its agent and model", async () => {
  const { agents, sessions, checks, prompts } = harness()

  const out = await agents.adopt(call("ses_root"), { session: "ses_away", name: "Helper", agent: "worker", model: "anthropic/claude-haiku-5-5" })
  const away = sessions.get("ses_away")!

  expect(out).toStartWith('Adopted agent "helper" (worker, anthropic/claude-haiku-5-5, ses_away) in /other.')
  expect(out).not.toContain("previous owner")
  expect(markerOf(away)).toEqual({ name: "helper", spawnedBy: "ses_root" })
  expect(away.title).toBe("helper")
  expect(checks.at(-1)).toEqual({ sessionID: "ses_root", agent: "build", action: "agents_adopt", resource: "worker" })
  expect(prompts).toEqual([])
  expect(await agents.stop(call("ses_root").sessionID, { name: "helper", remove: false })).toContain("Interrupted")
})

test("adopt keeps an agent's name and agent by default and names the previous owner", async () => {
  const { agents, checks, named } = harness()

  await agents.spawn(call("ses_root"), { prompt: say("a"), name: "builder", agent: "plan" })

  const builder = named("builder").id
  const out = await agents.adopt(call("ses_away"), { session: builder })

  expect(out).toContain('Adopted agent "builder" (plan, ' + builder + ")")
  expect(out).toContain('Its previous owner was session "Fix the login bug" (ses_root).')
  expect(checks.at(-1)?.resource).toBe("plan")
  expect(markerOf(named("builder"))?.spawnedBy).toBe("ses_away")
  await expect(agents.stop("ses_root", { name: builder, remove: true })).rejects.toThrow("is not owned by this session")
})

test("an adopted session without a name takes its title, made unique in its project", async () => {
  const { agents, sessions } = harness()

  await agents.spawn(call("ses_away"), { prompt: say("a"), name: "elsewhere" })

  expect(await agents.adopt(call("ses_root"), { session: "ses_away" })).toContain('Address it as "elsewhere-2"')
  expect(markerOf(sessions.get("ses_away")!)?.name).toBe("elsewhere-2")
})

test("an agent whose rules deny agents_adopt cannot adopt, and the session is unchanged", async () => {
  const { agents, sessions } = harness({}, directCall, { worker: WORKER })
  const before = sessions.get("ses_away")

  await expect(agents.adopt(call("ses_root", "worker"), { session: "ses_away", agent: "build" })).rejects.toThrow('Permission denied: agents_adopt on "build".')
  await expect(agents.adopt(call("ses_root"), { session: "ses_root" })).rejects.toThrow("That is this session")
  expect(sessions.get("ses_away")).toBe(before)
})

test("names are slugs that can never be mistaken for session IDs", () => {
  expect(slug("My Agent!")).toBe("my-agent")
  expect(slug("ses_trick")).toBe("agent-ses_trick")
  expect(uniqueName("My Agent!", ["my-agent"])).toBe("my-agent-2")
})

test("models parse as provider/model with an optional variant", () => {
  expect(parseModel("anthropic/claude-sonnet-5-5")).toEqual({ providerID: "anthropic", id: "claude-sonnet-5-5" })
  expect(parseModel("huggingface/deepseek-ai/DeepSeek#high")).toEqual({ providerID: "huggingface", id: "deepseek-ai/DeepSeek", variant: "high" })
  expect(() => parseModel("sonnet")).toThrow("provider/model")
})