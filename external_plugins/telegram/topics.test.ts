import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { apply, createTopics, TOPICS_PER_CHAT, topicList, type Topic, type TopicRecord } from './topics.ts'
import { topicOf } from './reply.ts'

const made: string[] = []
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function record(o: { max?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'topics-'))
  made.push(dir)
  let t = 1_000
  const logged: string[] = []
  const file = join(dir, 'topics.json')
  const topics = createTopics({ file, lockFile: join(dir, 'topics.lock'), log: l => logged.push(l), now: () => t, ...o })
  return { dir, file, topics, logged, advance(ms: number) { t += ms } }
}
const CHAT = '-1001'
const names = (topics: Record<string, Topic>) => Object.fromEntries(Object.entries(topics).map(([id, t]) => [id, t.name]))

test('the record learns a name from a creation, a rename from a rename that carries a name, and nothing from one without', async () => {
  const r = record()
  await r.topics.learn(CHAT, { kind: 'created', topic: '7', name: 'Health', date: 100 })
  expect(r.topics.of(CHAT)['7']).toEqual({ name: 'Health', source: 'created', named: 100, seen: 1_000 })
  await r.topics.learn(CHAT, { kind: 'edited', topic: '7', name: 'Health and sport', date: 200 })
  expect(r.topics.of(CHAT)['7']!.name).toBe('Health and sport')
  expect(r.topics.of(CHAT)['7']!.source).toBe('edited')
  // A rename that changes only the icon carries no name, and is no change.
  await r.topics.learn(CHAT, { kind: 'message', topic: '7' })
  expect(r.topics.of(CHAT)['7']!.name).toBe('Health and sport')
  expect(r.topics.of('-1002')).toEqual({})
})

test('a name from a creation reply fills the record only while it holds none, so a rename survives it, and a later rename still replaces it', async () => {
  const r = record()
  await r.topics.learn(CHAT, { kind: 'message', topic: '8', name: 'Jobs' })
  expect(r.topics.of(CHAT)['8']).toEqual({ name: 'Jobs', source: 'message', seen: 1_000 })
  await r.topics.learn(CHAT, { kind: 'edited', topic: '8', name: 'Work', date: 50 })
  expect(r.topics.of(CHAT)['8']!.name).toBe('Work')
  await r.topics.learn(CHAT, { kind: 'message', topic: '8', name: 'Jobs' })
  expect(r.topics.of(CHAT)['8']).toMatchObject({ name: 'Work', source: 'edited' })
})

test('a rename or a close written after a later one, by its notice\'s date, leaves the later name and the topic open', async () => {
  const r = record()
  await r.topics.learn(CHAT, { kind: 'edited', topic: '9', name: 'Newer', date: 300 })
  await r.topics.learn(CHAT, { kind: 'edited', topic: '9', name: 'Older', date: 200 })
  await r.topics.learn(CHAT, { kind: 'created', topic: '9', name: 'First', date: 100 })
  expect(r.topics.of(CHAT)['9']!.name).toBe('Newer')
  await r.topics.learn(CHAT, { kind: 'reopened', topic: '9', date: 400 })
  await r.topics.learn(CHAT, { kind: 'closed', topic: '9', date: 350 })
  expect(r.topics.of(CHAT)['9']!.closed).toBe(false)
  // Two within one second keep the last one written.
  await r.topics.learn(CHAT, { kind: 'closed', topic: '9', date: 400 })
  expect(r.topics.of(CHAT)['9']!.closed).toBe(true)
  await r.topics.learn(CHAT, { kind: 'reopened', topic: '9', date: 500 })
  expect(r.topics.of(CHAT)['9']!.closed).toBe(false)
})

test('the 1001st topic drops the least recently seen', async () => {
  const r = record({ max: 3 })
  for (const id of ['1', '2', '3']) { await r.topics.learn(CHAT, { kind: 'message', topic: id }); r.advance(10) }
  await r.topics.learn(CHAT, { kind: 'message', topic: '1' })
  r.advance(10)
  await r.topics.learn(CHAT, { kind: 'message', topic: '4' })
  expect(Object.keys(r.topics.of(CHAT)).sort()).toEqual(['1', '3', '4'])
  // At the real bound, each change applied as a write applies it: the
  // 1001st topic drops the first one seen.
  const full: TopicRecord = {}
  for (let i = 1; i <= 1001; i++) apply(full, CHAT, { kind: 'message', topic: String(i) }, i)
  expect(TOPICS_PER_CHAT).toBe(1000)
  expect(Object.keys(full[CHAT]!).length).toBe(1000)
  expect(full[CHAT]!['1']).toBeUndefined()
  expect(full[CHAT]!['1001']).toEqual({ seen: 1001 })
})

test('a second reader sees what the writer wrote, and two writers at once leave a file that parses and holds both', async () => {
  const r = record()
  const other = createTopics({ file: r.file, lockFile: join(r.dir, 'topics.lock') })
  await Promise.all([
    r.topics.learn(CHAT, { kind: 'created', topic: '10', name: 'A', date: 1 }),
    other.learn(CHAT, { kind: 'created', topic: '11', name: 'B', date: 1 }),
  ])
  expect(names(JSON.parse(readFileSync(r.file, 'utf8'))[CHAT])).toEqual({ 10: 'A', 11: 'B' })
  expect(names(other.of(CHAT))).toEqual({ 10: 'A', 11: 'B' })
  // No temporary file is left.
  expect(readdirSync(r.dir).sort()).toEqual(['topics.json', 'topics.lock'])
})

test('an unreadable file is moved aside with a log line and the record starts empty', async () => {
  const r = record()
  writeFileSync(r.file, '{"-1001": {"7": {"name": 5}}}')
  expect(r.topics.of(CHAT)).toEqual({})
  await r.topics.learn(CHAT, { kind: 'created', topic: '7', name: 'Health', date: 1 })
  expect(r.logged).toEqual(['topics.json is unreadable, moved aside. Starting fresh.'])
  expect(readdirSync(r.dir).filter(f => f.startsWith('topics.json.corrupt-')).length).toBe(1)
  expect(names(r.topics.of(CHAT))).toEqual({ 7: 'Health' })
  expect(existsSync(r.file)).toBe(true)
})

test('a topic is read from a message only when Telegram marks it a topic message', () => {
  expect(topicOf({ message_thread_id: 7, is_topic_message: true })).toBe('7')
  expect(topicOf({ message_thread_id: 7 })).toBeUndefined()
  expect(topicOf({})).toBeUndefined()
  expect(topicOf(undefined)).toBeUndefined()
})

// General's line comes first, so a tool answer the session cuts short drops
// only the oldest topics.
test('the list opens with General, then names each topic newest first, cleaned, marked when only its name at creation is known, closed', () => {
  const list = topicList({
    7: { name: 'Old', source: 'created', named: 1, seen: 1_000 },
    8: { name: 'Jobs', source: 'message', seen: 3_000 },
    9: { seen: 2_000, closed: true },
  }, n => n.toUpperCase())
  expect(list.split('\n')).toEqual([
    'A message sent with no message_thread_id goes to General. The list holds only the topics this bot has seen since its record began.',
    'message_thread_id 8: "JOBS" (name at creation, a later rename may be unseen), last seen 1970-01-01T00:00:03.000Z',
    'message_thread_id 9: name unknown, last seen 1970-01-01T00:00:02.000Z, closed',
    'message_thread_id 7: "OLD", last seen 1970-01-01T00:00:01.000Z',
  ])
})

test('a list with no topics opens with General, then says none were seen', () => {
  expect(topicList({}, n => n).split('\n')).toEqual([
    'A message sent with no message_thread_id goes to General. The list holds only the topics this bot has seen since its record began.',
    'No topics seen in this chat.',
  ])
})
