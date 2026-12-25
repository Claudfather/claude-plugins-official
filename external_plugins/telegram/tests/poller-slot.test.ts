/**
 * getUpdates slot-policy tests: prefer-live-holder, dead/stale reap,
 * recycled-PID guard, heartbeat, 409 slot release, audit trail. See
 * POLLER-SLOT.md.
 *
 * Every poller is pointed at a LOCAL stub Bot API via TELEGRAM_API_ROOT
 * (a healthy stub for the slot-mechanics tests, and for the exhaustion
 * tests a 409 stub that can be switched to healthy) — the suite never
 * touches Telegram and needs no real token. Pollers run the real server.ts
 * the way Claude Code does: a bun process with stdin held open (closing
 * stdin = the MCP client disconnect path).
 *
 * The scenarios run in file order and share one state dir on purpose —
 * the slot lifecycle under test IS sequential (claim → hijack attempt →
 * crash → reap → staleness → release → recycled PID), and the audit log
 * at the end must show that whole story.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const PLUGIN_DIR = join(import.meta.dir, '..')
const STATE_DIR = mkdtempSync(join(tmpdir(), 'tg-poller-slot-'))
const OTHER_STATE_DIR = mkdtempSync(join(tmpdir(), 'tg-poller-elsewhere-')) // a poller on another computer
const PID_FILE = join(STATE_DIR, 'bot.pid')
const DORMANT_FILE = join(STATE_DIR, 'bot.dormant')
const AUDIT_FILE = join(STATE_DIR, 'poller-audit.log')
const FAKE_TOKEN = '8888888:AAAAAAAAAAAAAAAAAAAA'

// A stand-in holder whose argv reads `bun server.ts` but which never polls or
// heartbeats: the reap path signals only a server.ts process.
const DECOY_DIR = mkdtempSync(join(tmpdir(), 'tg-decoy-'))
writeFileSync(join(DECOY_DIR, 'server.ts'), 'setInterval(() => {}, 1 << 30)\n')

// Stale threshold in server.ts is 120s (24x the 5s heartbeat cadence).
const BACKDATE_MS = 10 * 60 * 1000

type Poller = {
  proc: ReturnType<typeof Bun.spawn>
  pid: number
  stderr: () => string
  end: () => void
}

const procs: ReturnType<typeof Bun.spawn>[] = []

// --- stub Bot API servers ---------------------------------------------------

function botApiJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// Healthy: getMe answers a fake bot, getUpdates long-polls briefly and stays
// empty, everything else succeeds generically. A poller against this stub is
// a genuinely working poller (poll loop running -> heartbeat active).
async function healthyAnswer(req: Request): Promise<Response> {
  const method = new URL(req.url).pathname.split('/').pop() ?? ''
  if (method === 'getMe') {
    return botApiJson({
      ok: true,
      result: { id: 8888888, is_bot: true, first_name: 'stub', username: 'slot_test_bot' },
    })
  }
  if (method === 'getUpdates') {
    await Bun.sleep(1000)
    return botApiJson({ ok: true, result: [] })
  }
  return botApiJson({ ok: true, result: true })
}
const healthyStub = Bun.serve({ port: 0, fetch: healthyAnswer })

function conflict(): Response {
  return botApiJson(
    { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' },
    409,
  )
}

// Conflict: every call answers 409, so bot.init() itself throws and attempts
// accumulate without onStart ever resetting the counter — the exhaustion
// branch trips deterministically in ~30s (upstream backoff: 1+2+..+7s).
// Setting conflictOver ends the conflict: it then serves whoever polls, as
// Telegram serves one token.
let conflictOver = false
let conflictProbes = 0 // every getUpdates this stub gets
let endWaiting = () => {} // what another getUpdates does to the one that waits
const conflictStub = Bun.serve({
  port: 0,
  idleTimeout: 60, // a getUpdates of bot.start() waits 30 s
  fetch(req) {
    if (new URL(req.url).pathname.endsWith('/getUpdates')) {
      conflictProbes++
      return oneTokenAnswer(req)
    }
    return conflictOver ? healthyAnswer(req) : conflict()
  },
})

// As at Telegram: a getUpdates that waits ends the one already waiting with a
// 409. One that does not wait (timeout 0) is answered at once, whoever else
// polls, and ends nobody's.
async function oneTokenAnswer(req: Request): Promise<Response> {
  const { timeout = 0 } = (await req.json()) as { timeout?: number }
  const nothing = () => botApiJson({ ok: true, result: [] })
  if (timeout === 0) return nothing()
  if (!conflictOver) return conflict()
  endWaiting()
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(nothing()), timeout * 1000)
    endWaiting = () => {
      clearTimeout(timer)
      resolve(conflict())
    }
  })
}

// Mid-life conflict: getMe SUCCEEDS, getUpdates 409s. This is the production
// shape and the one conflictStub above cannot express — because getMe succeeds,
// onStart fires on every iteration, which is exactly what used to reset the
// attempt counter and strand the poller in a deaf busy loop.
const midlifeConflictStub = Bun.serve({
  port: 0,
  fetch(req) {
    const method = new URL(req.url).pathname.split('/').pop() ?? ''
    if (method === 'getMe') {
      return botApiJson({
        ok: true,
        result: { id: 8888888, is_bot: true, first_name: 'stub', username: 'slot_test_bot' },
      })
    }
    if (method === 'getUpdates') {
      return botApiJson(
        { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' },
        409,
      )
    }
    return botApiJson({ ok: true, result: true })
  },
})

// Transient mid-life conflict: the first two getUpdates 409, then the slot
// frees up and polling works. A poller must RIDE THIS OUT, not exit — the
// fix must not turn a recoverable blip into a self-eviction.
let flakyConflicts = 0
const flakyStub = Bun.serve({
  port: 0,
  async fetch(req) {
    const method = new URL(req.url).pathname.split('/').pop() ?? ''
    if (method === 'getMe') {
      return botApiJson({
        ok: true,
        result: { id: 8888888, is_bot: true, first_name: 'stub', username: 'slot_test_bot' },
      })
    }
    if (method === 'getUpdates') {
      if (flakyConflicts++ < 2) {
        return botApiJson(
          { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' },
          409,
        )
      }
      await Bun.sleep(1000)
      return botApiJson({ ok: true, result: [] })
    }
    return botApiJson({ ok: true, result: true })
  },
})

// --- helpers -----------------------------------------------------------------

function spawnPoller(apiRoot: string, stateDir = STATE_DIR): Poller {
  let buf = ''
  const proc = Bun.spawn({
    cmd: ['bun', 'server.ts'],
    cwd: PLUGIN_DIR,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    // Minimal env: never leak a real TELEGRAM_BOT_TOKEN from the caller.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TELEGRAM_STATE_DIR: stateDir,
      TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
      TELEGRAM_API_ROOT: apiRoot,
    },
  })
  const decoder = new TextDecoder()
  void (async () => {
    for await (const chunk of proc.stderr) buf += decoder.decode(chunk)
  })()
  procs.push(proc)
  return {
    proc,
    pid: proc.pid,
    stderr: () => buf,
    end: () => proc.stdin.end(),
  }
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await Bun.sleep(100)
  }
  throw new Error(`timed out waiting for: ${what}`)
}

function pidFile(): string | null {
  try {
    return readFileSync(PID_FILE, 'utf8')
  } catch {
    return null
  }
}

function dormantFile(): string | null {
  try {
    return readFileSync(DORMANT_FILE, 'utf8')
  } catch {
    return null
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const healthyRoot = `http://127.0.0.1:${healthyStub.port}`
const conflictRoot = `http://127.0.0.1:${conflictStub.port}`
const midlifeRoot = `http://127.0.0.1:${midlifeConflictStub.port}`
const flakyRoot = `http://127.0.0.1:${flakyStub.port}`

beforeAll(async () => {
  // server.ts imports resolve from the plugin dir; make sure deps exist.
  const install = Bun.spawn({ cmd: ['bun', 'install', '--no-summary'], cwd: PLUGIN_DIR })
  expect(await install.exited).toBe(0)
}, 120000)

afterAll(() => {
  for (const p of procs) p.kill('SIGKILL')
  healthyStub.stop(true)
  conflictStub.stop(true)
  midlifeConflictStub.stop(true)
  flakyStub.stop(true)
  rmSync(STATE_DIR, { recursive: true, force: true })
  rmSync(OTHER_STATE_DIR, { recursive: true, force: true })
  rmSync(DECOY_DIR, { recursive: true, force: true })
})

// --- the slot lifecycle -------------------------------------------------------

let A: Poller // the victim-to-be: a live, working poller
let C: Poller // claims after A crashes
let D: Poller // claims after reaping a stale holder
let E: Poller // meets a conflict that lasts, and falls asleep

test('boot claims the slot and audits the claim', async () => {
  A = spawnPoller(healthyRoot)
  await waitFor(() => pidFile() === String(A.pid), 'A to claim bot.pid')
  await waitFor(() => A.stderr().includes('polling as @slot_test_bot'), 'A to start polling')
  expect(readFileSync(AUDIT_FILE, 'utf8')).toMatch(
    new RegExp(`pid=${A.pid} ppid=\\d+ parent=".*" decision=claimed`),
  )
}, 20000)

test('a second instance DEFERS to the live fresh holder instead of killing it', async () => {
  const B = spawnPoller(healthyRoot)
  await waitFor(() => B.stderr().includes(`deferring to live holder pid=${A.pid}`), 'B to defer')
  expect(await B.proc.exited).toBe(0)

  // The old behavior this suite exists to prevent: SIGTERM of the live holder.
  expect(B.stderr()).not.toInclude('replacing stale poller')
  expect(A.stderr()).not.toInclude('shutting down')
  expect(alive(A.pid)).toBe(true)
  expect(pidFile()).toBe(String(A.pid))
  expect(readFileSync(AUDIT_FILE, 'utf8')).toInclude(`decision=deferred pid=${A.pid}`)
}, 20000)

test('a DEAD holder is still reaped (crashed-session orphans cannot pin the token)', async () => {
  A.proc.kill('SIGKILL') // crash: no graceful unlink, bot.pid left behind
  await A.proc.exited
  await waitFor(() => !alive(A.pid), 'A to be gone')
  expect(pidFile()).toBe(String(A.pid)) // the stale slot file survives the crash

  C = spawnPoller(healthyRoot)
  await waitFor(() => pidFile() === String(C.pid), 'C to claim the crashed slot')
  // server.ts appends the claim's audit line just after it writes bot.pid,
  // so wait for the line rather than read the log once.
  await waitFor(
    () => new RegExp(`pid=${C.pid} .*decision=claimed`).test(readFileSync(AUDIT_FILE, 'utf8')),
    'C to audit its claim',
  )
}, 20000)

test('an alive-but-STALE holder is reaped (deaf holders stay reclaimable)', async () => {
  C.end() // graceful client disconnect: C unlinks and exits
  await C.proc.exited
  await waitFor(() => pidFile() === null, 'C to release the slot')

  // A live server.ts that never heartbeats, holding a backdated slot file —
  // the shape of a holder whose poll loop died without releasing the slot.
  const decoy = Bun.spawn({ cmd: ['bun', 'server.ts'], cwd: DECOY_DIR })
  procs.push(decoy)
  writeFileSync(PID_FILE, String(decoy.pid))
  const old = new Date(Date.now() - BACKDATE_MS)
  utimesSync(PID_FILE, old, old)

  D = spawnPoller(healthyRoot)
  await waitFor(() => D.stderr().includes(`replacing stale poller pid=${decoy.pid}`), 'D to reap the stale holder')
  await waitFor(() => pidFile() === String(D.pid), 'D to claim the slot')
  expect(readFileSync(AUDIT_FILE, 'utf8')).toInclude(`decision=reaped pid=${decoy.pid}`)
}, 20000)

test('the holder heartbeats bot.pid mtime while the poll loop runs', async () => {
  await waitFor(() => D.stderr().includes('polling as @slot_test_bot'), 'D to start polling')
  const m1 = statSync(PID_FILE).mtimeMs
  // Heartbeat cadence is 5s (the orphan-watchdog interval).
  await waitFor(() => statSync(PID_FILE).mtimeMs > m1, 'mtime to advance', 8000)
  expect(pidFile()).toBe(String(D.pid)) // content untouched: bare pid, no rewrite
}, 20000)

test('persistent 409 exhaustion RELEASES the slot, sleeps, and polls again when the token is free', async () => {
  D.end()
  await D.proc.exited
  await waitFor(() => pidFile() === null, 'D to release the slot')

  E = spawnPoller(conflictRoot)
  await waitFor(() => pidFile() === String(E.pid), 'E to claim the slot')
  await waitFor(
    () => E.stderr().includes('409 Conflict persists after 8 attempts'),
    'E to exhaust its 409 retries',
    50000,
  )
  await waitFor(() => pidFile() === null, 'E to release the slot', 5000)
  const asleep = new RegExp(`^${E.pid} (\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z)\\n$`)
  await waitFor(() => asleep.test(dormantFile() ?? ''), 'E to write bot.dormant', 5000)
  const since = asleep.exec(dormantFile()!)![1]
  await waitFor(
    () => new RegExp(`pid=${E.pid} .* decision=dormant since=${since}`).test(readFileSync(AUDIT_FILE, 'utf8')),
    'E to audit that it sleeps',
    5000,
  )
  expect(alive(E.pid)).toBe(true)
  expect(E.stderr()).not.toInclude('shutting down')
  const m1 = statSync(DORMANT_FILE).mtimeMs
  await waitFor(() => statSync(DORMANT_FILE).mtimeMs > m1, 'bot.dormant mtime to advance', 8000)

  // An audit file that outgrew its size while E lives is cut at E's next line, not only at the next boot.
  const old = `2026-01-01T00:00:00.000Z pid=1 ppid=1 parent="${'x'.repeat(1000)}" decision=claimed\n`
  writeFileSync(AUDIT_FILE, old.repeat(300) + readFileSync(AUDIT_FILE, 'utf8'))

  conflictOver = true
  // Nobody else polls: E's question waits its whole time and is answered.
  await waitFor(() => pidFile() === String(E.pid), 'E to take the slot again', 80000)
  // The awake line is written last, after bot.dormant is removed.
  await waitFor(
    () => readFileSync(AUDIT_FILE, 'utf8').includes(`decision=awake since=${since} probes=1\n`),
    'E to audit that it is awake',
    5000,
  )
  expect(statSync(AUDIT_FILE).size).toBeLessThan(256 * 1024)
  expect(dormantFile()).toBe(null)
  await waitFor(() => E.stderr().includes('polling as @slot_test_bot'), 'E to poll again')

  // The conflict comes back within 30 s: asleep at once, not after another eight, and still since the first time.
  conflictOver = false
  endWaiting()
  await waitFor(() => asleep.exec(dormantFile() ?? '')?.[1] === since, 'E to fall asleep again', 5000)
  expect(pidFile()).toBe(null)
}, 140000)

test('a live second poller elsewhere keeps a sleeping one asleep', async () => {
  const wakes = () => readFileSync(AUDIT_FILE, 'utf8').match(new RegExp(`pid=${E.pid} .* decision=awake`, 'g'))?.length
  const starts = (p: Poller) => p.stderr().split('polling as @').length - 1
  const asleep = dormantFile()
  const before = wakes()

  conflictOver = true
  const M = spawnPoller(conflictRoot, OTHER_STATE_DIR)
  await waitFor(() => starts(M) === 1, 'M to poll')
  // E's question ends M's request. M polls again after its first retry, and that ends E's question.
  await waitFor(() => M.stderr().includes('409 Conflict'), "E's question to reach M", 65000)
  await waitFor(() => starts(M) === 2, 'M to poll again')
  await Bun.sleep(2000)

  expect(wakes()).toBe(before)
  expect(dormantFile()).toBe(asleep)
  expect(pidFile()).toBe(null)
  expect(M.stderr().match(/409 Conflict/g)).toHaveLength(1)
  expect(M.stderr()).toInclude('retrying in 1s')

  E.end()
  await E.proc.exited
  await waitFor(() => pidFile() === null, 'E to release the slot on exit', 5000)
  expect(dormantFile()).toBe(null)
  M.end()
  await M.proc.exited
}, 100000)

test('a sleeping poller asks nobody while a live poller holds the slot, ' +
  'and leaves nothing behind when its session ends', async () => {
  conflictOver = false
  const J = spawnPoller(conflictRoot)
  await waitFor(() => dormantFile()?.startsWith(`${J.pid} `) === true, 'J to fall asleep', 50000)
  const probesAsleep = conflictProbes

  const K = spawnPoller(healthyRoot)
  await waitFor(() => pidFile() === String(K.pid), 'K to claim the free slot')
  await Bun.sleep(65000) // past J's one-minute question: there is nothing to wait for when nothing is sent
  expect(conflictProbes).toBe(probesAsleep)
  expect(readFileSync(AUDIT_FILE, 'utf8')).toMatch(new RegExp(`pid=${J.pid} .* decision=waiting pid=${K.pid}`))
  expect(pidFile()).toBe(String(K.pid))

  J.end()
  expect(await J.proc.exited).toBe(0)
  expect(dormantFile()).toBe(null)
  expect(pidFile()).toBe(String(K.pid))

  K.end()
  await K.proc.exited
  await waitFor(() => pidFile() === null, 'K to release the slot')
}, 140000)

// --- recycled PIDs: bot.pid names a live process that is not a poller --------
//
// PIDs wrap. A holder that died uncleanly leaves its pid in bot.pid, and the
// kernel can hand that pid to any new process. Only a server.ts process can be
// a holder, so a newcomer must neither SIGTERM such a process nor defer to it.

test('a recycled PID at a STALE bot.pid is not signalled, and the newcomer claims', async () => {
  const stranger = Bun.spawn({ cmd: ['sleep', '600'] })
  procs.push(stranger)
  writeFileSync(PID_FILE, String(stranger.pid))
  const old = new Date(Date.now() - BACKDATE_MS)
  utimesSync(PID_FILE, old, old)

  const H = spawnPoller(healthyRoot)
  await waitFor(() => pidFile() === String(H.pid), 'H to claim the slot')
  await Bun.sleep(200)
  expect(H.stderr()).not.toInclude('replacing stale poller')
  expect(alive(stranger.pid)).toBe(true)
  expect(readFileSync(AUDIT_FILE, 'utf8')).toInclude(`decision=ignored pid=${stranger.pid}`)
  H.end()
  await H.proc.exited
  await waitFor(() => pidFile() === null, 'H to release the slot')
}, 20000)

test('a recycled PID at a FRESH bot.pid is not deferred to, and the newcomer claims', async () => {
  // Fresh mtime: the holder died uncleanly moments ago and its pid was reused.
  const stranger = Bun.spawn({ cmd: ['sleep', '600'] })
  procs.push(stranger)
  writeFileSync(PID_FILE, String(stranger.pid))

  const I = spawnPoller(healthyRoot)
  await waitFor(() => pidFile() === String(I.pid), 'I to claim the slot')
  expect(I.stderr()).not.toInclude('deferring to live holder')
  expect(alive(stranger.pid)).toBe(true)
  expect(readFileSync(AUDIT_FILE, 'utf8')).toInclude(`decision=ignored pid=${stranger.pid}`)
  I.end()
  await I.proc.exited
  await waitFor(() => pidFile() === null, 'I to release the slot')
}, 20000)

test('the audit trail tells the whole story in a parseable format', () => {
  const lines = readFileSync(AUDIT_FILE, 'utf8').trim().split('\n')
  // A claimed, B deferred, C claimed, D reaped + claimed, E claimed and then asleep, awake, asleep,
  // J claimed + asleep + waiting, K claimed, H and I each ignored + claimed.
  expect(lines.length).toBeGreaterThanOrEqual(10)
  for (const line of lines) {
    expect(line).toMatch(
      /^\d{4}-\d{2}-\d{2}T[\d:.]+Z pid=\d+ ppid=\d+ parent=".*" decision=(claimed|deferred pid=\d+|reaped pid=\d+|ignored pid=\d+|dormant since=\d{4}-\d{2}-\d{2}T[\d:.]+Z|waiting pid=\d+|awake since=\d{4}-\d{2}-\d{2}T[\d:.]+Z probes=\d+)$/,
    )
  }
})


// --- mid-life 409: the production shape (issue #4) ---------------------------
//
// conflictStub 409s getMe too, so onStart never fires and attempts accumulate
// by accident. In production getMe succeeds and only getUpdates 409s — onStart
// fires every iteration. The counter used to reset there, so the exhaustion
// branch was unreachable and the backoff computed to 1000*0 = 0ms: a deaf busy
// loop whose still-running poll loop kept bot.pid fresh, defeating the
// staleness reap as well. Both tests below fail on the pre-fix server.ts.

test('a persistent MID-LIFE 409 (getMe ok, getUpdates 409) exhausts and RELEASES the slot', async () => {
  await waitFor(() => pidFile() === null, 'the slot to be free before this scenario', 10000)

  const F = spawnPoller(midlifeRoot)
  await waitFor(() => pidFile() === String(F.pid), 'F to claim the slot')
  // It really does start polling — this is what makes it the mid-life shape.
  await waitFor(() => F.stderr().includes('polling as @'), 'F to start polling')

  await waitFor(
    () => F.stderr().includes('409 Conflict persists after 8 attempts'),
    'F to exhaust its 409 retries despite onStart firing each iteration',
    50000,
  )
  await waitFor(() => pidFile() === null, 'F to release the slot', 5000)
  await waitFor(() => dormantFile()?.startsWith(`${F.pid} `) === true, 'F to fall asleep', 5000)
  expect(alive(F.pid)).toBe(true)

  // The busy-loop signature: a 0s retry. Backoff must actually back off.
  expect(F.stderr()).not.toInclude('retrying in 0s')
  expect(F.stderr()).toInclude('retrying in 1s')

  F.end()
  await F.proc.exited
  expect(dormantFile()).toBe(null)
}, 70000)

test('a TRANSIENT mid-life 409 recovers and keeps polling (no self-eviction)', async () => {
  await waitFor(() => pidFile() === null, 'the slot to be free before this scenario', 10000)

  const G = spawnPoller(flakyRoot)
  await waitFor(() => pidFile() === String(G.pid), 'G to claim the slot')
  await waitFor(() => G.stderr().includes('409 Conflict'), 'G to hit the transient conflict', 15000)

  // Once the conflict clears it must settle into polling and STAY — the whole
  // point of a recoverable blip is that it is survivable.
  await waitFor(() => flakyConflicts > 2, 'the stub to stop conflicting', 20000)
  await Bun.sleep(3000)

  expect(alive(G.pid)).toBe(true)
  expect(pidFile()).toBe(String(G.pid))
  expect(G.stderr()).not.toInclude('persists after 8 attempts')
  expect(G.stderr()).not.toInclude('retrying in 0s')

  G.end()
  await G.proc.exited
}, 60000)
