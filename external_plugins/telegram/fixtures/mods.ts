// A stand-in for the Claude Code mods API a hooks module sees, for the tests
// of hooks/owner-words.ts: `on` keeps each hook and refuses an event
// registered twice with no matcher, as Claude Code does, and `$` records each
// call to the server's tools and each prompt submitted, answering from what
// the test queued, reads the conversation the test gives, in its plain form or
// its API form, and runs $.clock.every's timers when the test ticks them.
// The CI job has no Claude Code, so `claude plugin test` cannot run there;
// this runs under bun test. A fresh copy of the module per test keeps
// its memory apart.

export type Submit = { text: string; asUser?: true }

// What a session.append hook is given: the row's door, its origin and its
// message, as Claude Code's mods declarations describe the event.
export type AppendEvent = { door?: string; origin?: { kind: string; server?: string }; message: { content: unknown; [k: string]: unknown }; uuid?: string }

// also registers more hooks after the module's own, through the same on, as
// a module that registers an event twice would.
export async function loadModule(opts: { also?: (on: (event: string, ...rest: any[]) => void) => void } = {}) {
  const mod = await import(`../hooks/owner-words.ts?test=${Math.random()}`)
  const hooks = new Map<string, ((...args: any[]) => any)[]>()
  // Each event registered with no matcher, which Claude Code refuses to see
  // twice: the module then fails to load.
  const unmatched = new Set<string>()
  const on = (event: string, ...rest: any[]) => {
    const fn = rest.at(-1)
    const matched = rest.length === 2
    if (!matched && unmatched.has(event)) throw new Error(`on("${event}") is registered twice without a matcher`)
    if (!matched) unmatched.add(event)
    hooks.set(event, [...(hooks.get(event) ?? []), fn])
  }
  mod.register(on)
  opts.also?.(on)
  let now = 1_000_000
  // The server's answers to owner_words_due, in order; a call with none
  // queued answers nothing due.
  const answers: unknown[] = []
  // The module's calls of owner_words_due (and of any tool but
  // arrivals_taken), and its calls of arrivals_taken, apart.
  const calls: { server: string; tool: string; args: any }[] = []
  const taken: { server: string; args: any }[] = []
  // How many of the next arrivals_taken calls fail, each as a throw.
  let failing = 0
  // What each submit resolves to: {} sent, { drop } refused or dropped, or an
  // Error to throw.
  const outcomes: unknown[] = []
  const submits: Submit[] = []
  // The conversation the module reads: its rows, as the plain form lists
  // them (user and assistant rows alone), and the folds and tool results the
  // API form holds beside them as text. A read answers the API form only
  // when asked { as: 'api' }. A read may throw or answer { deny }.
  const conversation = { rows: [] as unknown[], api: [] as unknown[] }
  let read: 'ok' | 'throw' | 'deny' = 'ok'
  const reads: unknown[] = []
  // Each call waits for the test to let it settle, when held; each submit
  // likewise, on its own hold.
  let hold: Promise<void> | undefined
  let holdSubmit: Promise<void> | undefined
  // The timers the module set with $.clock.every, each until it cancels.
  const timers: { ms: number; fn: () => unknown; live: boolean }[] = []
  const $ = {
    plugin: { name: 'telegram', root: '/plugin' },
    clock: {
      now: async () => now,
      every: (ms: number, fn: () => unknown) => {
        const timer = { ms, fn, live: true }
        timers.push(timer)
        return { cancel: () => { timer.live = false } }
      },
    },
    mcp: {
      call: async (server: string, tool: string, args: any) => {
        if (tool === 'arrivals_taken') taken.push({ server, args: structuredClone(args) })
        else calls.push({ server, tool, args })
        if (hold) await hold
        if (tool === 'arrivals_taken') {
          if (failing > 0) { failing--; throw new Error('the server is not connected') }
          return { content: [{ type: 'text', text: JSON.stringify({ taken: args.keys.length }) }], isError: false }
        }
        const answer = answers.shift() ?? { user_id: '2', due: [], keys: [] }
        return { content: [{ type: 'text', text: JSON.stringify(answer) }], isError: false }
      },
    },
    prompt: {
      submit: async (input: Submit) => {
        submits.push(input)
        if (holdSubmit) await holdSubmit
        const outcome = outcomes.shift() ?? {}
        if (outcome instanceof Error) throw outcome
        return outcome
      },
    },
    session: {
      messages: async (opts?: { as?: string }) => {
        reads.push(opts ?? {})
        if (read === 'throw') throw new Error('no conversation')
        if (read === 'deny') return { deny: 'refused' }
        return opts?.as === 'api' ? [...conversation.rows, ...conversation.api] : [...conversation.rows]
      },
    },
  }
  const fire = async (event: string, e: unknown) => {
    let result: unknown
    for (const fn of hooks.get(event) ?? []) result = await fn($, e, async (x: unknown) => ({ passed: x }))
    return result
  }
  return {
    mod, hooks, calls, taken, submits, answers, outcomes, conversation, reads,
    setNow: (t: number) => { now = t },
    failTaken: (n: number) => { failing = n },
    setRead: (r: 'ok' | 'throw' | 'deny') => { read = r },
    holdCalls: () => { let release!: () => void; hold = new Promise(r => { release = r }); return () => { hold = undefined; release() } },
    holdSubmits: () => { let release!: () => void; holdSubmit = new Promise(r => { release = r }); return () => { holdSubmit = undefined; release() } },
    // Fires turn.complete as Claude Code does, and resolves with what the
    // hook returned, before the module's call settles.
    turnComplete(e: { durationMs: number; isAborted?: boolean; agentId?: string; turnId?: string }) {
      return fire('turn.complete', { answer: '', turnId: 't', isAborted: false, reason: 'answer', ...e })
    },
    turnStart(e: { turnId: string; agentId?: string }) {
      return fire('turn.start', { text: '', ...e })
    },
    sessionStart() {
      return fire('session.start', { cwd: '/work', surface: 'terminal', isInteractive: true })
    },
    // Fires session.append for one row, and resolves with what the hook
    // passed on.
    append(e: AppendEvent) {
      return fire('session.append', { uuid: 'u', ...e })
    },
    // One tick of every live timer, or of those set with one period.
    async tick(ms?: number) { for (const t of timers.filter(t => t.live && (ms === undefined || t.ms === ms))) await t.fn() },
    liveTimers: (ms?: number) => timers.filter(t => t.live && (ms === undefined || t.ms === ms)).length,
    // Claude Code unloads the module: its environment's dispose cancels each
    // timer it set.
    unload() { for (const t of timers) t.live = false },
    // Lets every queued call and submit settle.
    async settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); await Bun.sleep(1) },
  }
}
