import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MAX_PERSISTED_SESSIONS,
  QUEUED_MESSAGES_STORAGE_KEY,
  deletePersistedSession,
  persistSessionQueue,
  prunePersistedQueues,
  readPersistedQueue,
  readPersistedQueues,
  type PersistedQueueMap,
} from './queuedMessagesPersistenceStore'
import type { QueuedUserMessage } from './chatStore'

class FakeStorage {
  #map = new Map<string, string>()
  getItem(key: string): string | null { return this.#map.get(key) ?? null }
  setItem(key: string, value: string): void { this.#map.set(key, value) }
  removeItem(key: string): void { this.#map.delete(key) }
  clear(): void { this.#map.clear() }
}

function makeMessage(overrides: Partial<QueuedUserMessage> = {}): QueuedUserMessage {
  return {
    id: 'queued-1',
    content: 'hello',
    displayContent: 'hello',
    createdAt: 1,
    ...overrides,
  }
}

let storage: FakeStorage

describe('queued message persistence', () => {
  beforeEach(() => {
    storage = new FakeStorage()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('round-trips a session queue and its pause reason', () => {
    persistSessionQueue('s1', [makeMessage()], 'restored', storage)

    const entry = readPersistedQueue('s1', storage)
    expect(entry?.messages).toHaveLength(1)
    expect(entry?.messages[0]?.content).toBe('hello')
    expect(entry?.paused).toBe('restored')
  })

  it('drops base64 attachment data but keeps the file reference', () => {
    persistSessionQueue('s1', [makeMessage({
      attachments: [
        { type: 'image', name: 'shot.png', path: '/tmp/shot.png', mimeType: 'image/png', data: 'data:image/png;base64,AAAA' },
      ],
    })], undefined, storage)

    const stored = readPersistedQueue('s1', storage)!.messages[0]!.attachments![0]!
    expect(stored.path).toBe('/tmp/shot.png')
    expect(stored.name).toBe('shot.png')
    expect('data' in stored).toBe(false)
  })

  it('drops a pasted image with no path, keeping the rest of the prompt', () => {
    persistSessionQueue('s1', [makeMessage({
      attachments: [
        { type: 'image', name: 'paste.png', mimeType: 'image/png', data: 'data:image/png;base64,AAAA' },
        { type: 'file', name: 'a.ts', path: '/repo/a.ts' },
      ],
    })], undefined, storage)

    const stored = readPersistedQueue('s1', storage)!.messages[0]!
    expect(stored.attachments!.map((a) => a.name)).toEqual(['a.ts'])
  })

  it('drops an image-only prompt that would otherwise send empty', () => {
    persistSessionQueue('s1', [makeMessage({
      content: '',
      displayContent: '',
      attachments: [
        { type: 'image', name: 'paste.png', mimeType: 'image/png', data: 'data:image/png;base64,AAAA' },
      ],
    })], undefined, storage)

    expect(readPersistedQueue('s1', storage)).toBeNull()
  })

  it('rejects stored messages whose attachments are the wrong shape', () => {
    storage.setItem(QUEUED_MESSAGES_STORAGE_KEY, JSON.stringify({
      s1: {
        savedAt: 1,
        messages: [{ id: 'q', content: 'x', displayContent: 'x', createdAt: 1, attachments: 'nope' }],
      },
    }))
    expect(readPersistedQueues(storage)).toEqual({})
  })

  it('removes the entry when the queue drains to empty', () => {
    persistSessionQueue('s1', [makeMessage()], undefined, storage)
    persistSessionQueue('s1', [], undefined, storage)

    expect(readPersistedQueue('s1', storage)).toBeNull()
    expect(readPersistedQueues(storage)).toEqual({})
  })

  it('reads corrupt or foreign blobs as empty', () => {
    storage.setItem(QUEUED_MESSAGES_STORAGE_KEY, '{not json')
    expect(readPersistedQueues(storage)).toEqual({})

    storage.setItem(QUEUED_MESSAGES_STORAGE_KEY, JSON.stringify({ s1: { messages: [{ id: 1 }] } }))
    expect(readPersistedQueues(storage)).toEqual({})
  })

  it('prunes to the newest N sessions and drops empty queues', () => {
    const map: PersistedQueueMap = {}
    for (let i = 0; i < DEFAULT_MAX_PERSISTED_SESSIONS + 5; i += 1) {
      map[`s${i}`] = { messages: [makeMessage({ id: `m${i}` })], savedAt: i }
    }
    map.empty = { messages: [], savedAt: 10_000 }

    const pruned = prunePersistedQueues(map)
    expect(Object.keys(pruned)).toHaveLength(DEFAULT_MAX_PERSISTED_SESSIONS)
    expect(pruned.empty).toBeUndefined()
    // Oldest (savedAt 0..4) are the ones evicted; newest survive.
    expect(pruned.s0).toBeUndefined()
    expect(pruned[`s${DEFAULT_MAX_PERSISTED_SESSIONS + 4}`]).toBeDefined()
  })

  it('deletes a single session without disturbing the rest', () => {
    persistSessionQueue('s1', [makeMessage()], undefined, storage)
    persistSessionQueue('s2', [makeMessage({ id: 'queued-2' })], undefined, storage)

    deletePersistedSession('s1', storage)

    expect(readPersistedQueue('s1', storage)).toBeNull()
    expect(readPersistedQueue('s2', storage)?.messages[0]?.id).toBe('queued-2')
  })

  it('survives a storage that throws on write', () => {
    const throwing = {
      getItem: () => null,
      setItem: () => { throw new Error('quota') },
      removeItem: () => {},
    }
    expect(() => persistSessionQueue('s1', [makeMessage()], undefined, throwing)).not.toThrow()
  })
})
