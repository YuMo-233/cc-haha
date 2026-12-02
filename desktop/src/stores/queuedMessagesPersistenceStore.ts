import type { AttachmentRef } from '../types/chat'
import type { QueuedUserMessage, QueuedMessageAutoSendPause } from './chatStore'

/**
 * The prompt queue used to live only in memory, so a restart (an app update, a
 * power cut, a crash) silently dropped prompts the user believed were still
 * waiting. This store writes each session's queue to localStorage so reopening
 * the session brings it back — paused, so nothing fires before the user says go.
 *
 * Its own key rather than a user-settings field: the queue is per-renderer state
 * that never leaves this machine, and a phone on the same session should not
 * inherit the desktop's undelivered drafts.
 */
export const QUEUED_MESSAGES_STORAGE_KEY = 'cc-haha-queued-user-messages'

/**
 * Cap the number of sessions we keep queued prompts for. Removed sessions are
 * pruned by `savedAt`, oldest first, so a long-lived install cannot grow the
 * blob without bound.
 */
export const DEFAULT_MAX_PERSISTED_SESSIONS = 30

type PersistenceStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export type PersistedQueuedMessage = {
  id: string
  content: string
  displayContent: string
  createdAt: number
  sessionReferences?: Array<{ sessionId: string }>
  attachments?: AttachmentRef[]
  displayAttachments?: AttachmentRef[]
}

export type PersistedQueueEntry = {
  messages: PersistedQueuedMessage[]
  paused?: QueuedMessageAutoSendPause
  savedAt: number
}

export type PersistedQueueMap = Record<string, PersistedQueueEntry>

function getStorage(): PersistenceStorage | null {
  try { return globalThis.localStorage ?? null } catch { return null }
}

/**
 * Drop the base64 `data` blob from an attachment. A pasted screenshot can be a
 * megabyte of base64; persisting that would blow the localStorage quota and, for
 * an image with no `path`, the restored prompt could not be re-sent anyway. We
 * keep the path/name/mimeType so a file reference survives a restart intact.
 */
function stripAttachment(attachment: AttachmentRef): AttachmentRef | null {
  // A pasted screenshot arrives as base64 `data` with no `path`. That blob is
  // dropped on purpose (quota), which leaves an attachment that can never be
  // re-sent. Drop it here rather than restoring a prompt that looks queued but
  // fires empty.
  if (!attachment.path) return null
  const { data: _data, ...rest } = attachment
  return rest
}

function stripMessage(message: QueuedUserMessage): PersistedQueuedMessage | null {
  const attachments = message.attachments
    ?.map(stripAttachment)
    .filter((attachment): attachment is AttachmentRef => attachment !== null)
  const displayAttachments = message.displayAttachments
    ?.map(stripAttachment)
    .filter((attachment): attachment is AttachmentRef => attachment !== null)
  // Nothing restorable: an image-only prompt with no file path cannot be sent
  // after a restart, so keep it out of the queue instead of sending empty.
  if (!message.content.trim() && !attachments?.length) return null
  return {
    id: message.id,
    content: message.content,
    displayContent: message.displayContent,
    createdAt: message.createdAt,
    ...(message.sessionReferences?.length ? { sessionReferences: message.sessionReferences } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(displayAttachments?.length ? { displayAttachments } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isAttachmentRef(value: unknown): value is AttachmentRef {
  return isRecord(value) && typeof value.type === 'string' &&
    (value.path === undefined || typeof value.path === 'string')
}

function isOptionalAttachmentList(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(isAttachmentRef))
}

function isPersistedMessage(value: unknown): value is PersistedQueuedMessage {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' &&
    typeof value.content === 'string' &&
    typeof value.displayContent === 'string' &&
    typeof value.createdAt === 'number' &&
    isOptionalAttachmentList(value.attachments) &&
    isOptionalAttachmentList(value.displayAttachments)
}

function isPersistedEntry(value: unknown): value is PersistedQueueEntry {
  if (!isRecord(value)) return false
  if (!Array.isArray(value.messages) || !value.messages.every(isPersistedMessage)) return false
  if (typeof value.savedAt !== 'number') return false
  if (value.paused !== undefined &&
      value.paused !== 'turn-error' &&
      value.paused !== 'send-failed' &&
      value.paused !== 'restored') return false
  return true
}

/** Read and validate the whole blob. Corrupt or foreign data reads as empty. */
export function readPersistedQueues(
  storage: PersistenceStorage | null = getStorage(),
): PersistedQueueMap {
  if (!storage) return {}
  try {
    const raw = storage.getItem(QUEUED_MESSAGES_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return {}
    const result: PersistedQueueMap = {}
    for (const [sessionId, entry] of Object.entries(parsed)) {
      if (sessionId && isPersistedEntry(entry)) result[sessionId] = entry
    }
    return result
  } catch {
    return {}
  }
}

export function readPersistedQueue(
  sessionId: string,
  storage: PersistenceStorage | null = getStorage(),
): PersistedQueueEntry | null {
  return readPersistedQueues(storage)[sessionId] ?? null
}

function writeAll(map: PersistedQueueMap, storage: PersistenceStorage | null): void {
  if (!storage) return
  try {
    storage.setItem(QUEUED_MESSAGES_STORAGE_KEY, JSON.stringify(map))
  } catch { /* Keep the composer usable when storage is full or unavailable. */ }
}

/**
 * Keep only the `limit` most recently saved sessions. An entry with an empty
 * queue is dropped here too, so a drained session leaves nothing behind.
 */
export function prunePersistedQueues(
  map: PersistedQueueMap,
  limit: number = DEFAULT_MAX_PERSISTED_SESSIONS,
): PersistedQueueMap {
  const nonEmpty = Object.entries(map)
    .filter(([, entry]) => entry.messages.length > 0)
    .sort(([, a], [, b]) => b.savedAt - a.savedAt)
    .slice(0, Math.max(0, limit))
  return Object.fromEntries(nonEmpty)
}

/** Persist one session's queue. An empty queue removes the session's entry. */
export function persistSessionQueue(
  sessionId: string,
  messages: QueuedUserMessage[],
  paused: QueuedMessageAutoSendPause | undefined,
  storage: PersistenceStorage | null = getStorage(),
): void {
  const map = readPersistedQueues(storage)
  const persistedMessages = messages
    .map(stripMessage)
    .filter((message): message is PersistedQueuedMessage => message !== null)
  if (persistedMessages.length === 0) {
    if (!(sessionId in map)) return
    delete map[sessionId]
  } else {
    map[sessionId] = {
      messages: persistedMessages,
      ...(paused !== undefined ? { paused } : {}),
      savedAt: Date.now(),
    }
  }
  writeAll(prunePersistedQueues(map), storage)
}

export function deletePersistedSession(
  sessionId: string,
  storage: PersistenceStorage | null = getStorage(),
): void {
  const map = readPersistedQueues(storage)
  if (!(sessionId in map)) return
  delete map[sessionId]
  writeAll(map, storage)
}
