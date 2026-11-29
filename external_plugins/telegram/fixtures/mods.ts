// A stand-in for the Claude Code mods API a hooks module sees, for the tests
// of hooks/owner-words.ts: `on` keeps each hook, and `$` records each call to
// the server's tool and each prompt submitted, answering from what the test
// queued. The CI job has no Claude Code, so `claude plugin test` cannot run
// there; this runs under bun test. A fresh copy of the module per test keeps
// its memory apart.

export type Submit = { text: string; asUser?: true }

export async function loadModule() {
  const mod = await import(`../hooks/owner-words.ts?test=${Math.random()}`)
  const hooks = new Map<string, ((...args: any[]) => any)[]>()
  mod.register((event: string, fn: (...args: any[]) => any) => {
    hooks.set(event, [...(hooks.get(event) ?? []), fn])
  })
  let now = 1_000_000
  // The server's answers, in order; a call with none queued answers nothing due.
  const answers: unknown[] = []
  const calls: { server: string; tool: string; args: any }[] = []
  // What each submit resolves to: {} sent, { drop } refused or dropped, or an
  // Error to throw.
  const outcomes: unknown[] = []
  const submits: Submit[] = []
  // Each call and submit waits for the test to let it settle, when held.
  let hold: Promise<void> | undefined
  const $ = {
    plugin: { name: 'telegram', root: '/plugin' },
    clock: { now: async () => now },
    mcp: {
      call: async (server: string, tool: string, args: any) => {
        calls.push({ server, tool, args })
        if (hold) await hold
        const answer = answers.shift() ?? { user_id: '2', due: [], keys: [] }
        return { content: [{ type: 'text', text: JSON.stringify(answer) }], isError: false }
      },
    },
    prompt: {
      submit: async (input: Submit) => {
        submits.push(input)
        const outcome = outcomes.shift() ?? {}
        if (outcome instanceof Error) throw outcome
        return outcome
      },
    },
  }
  return {
    mod, calls, submits, answers, outcomes,
    setNow: (t: number) => { now = t },
    holdCalls: () => { let release!: () => void; hold = new Promise(r => { release = r }); return () => { hold = undefined; release() } },
    // Fires turn.complete as Claude Code does, and resolves with what the
    // hook returned, before the module's call settles.
    async turnComplete(e: { durationMs: number; isAborted?: boolean; agentId?: string }) {
      let result: unknown
      for (const fn of hooks.get('turn.complete') ?? []) result = await fn($, { answer: '', turnId: 't', isAborted: false, reason: 'answer', ...e }, async (x: unknown) => ({ passed: x }))
      return result
    },
    // Lets every queued call and submit settle.
    async settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); await Bun.sleep(1) },
  }
}
