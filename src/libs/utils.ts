import * as Y from 'yjs'
import * as syncProtocol from "y-protocols/sync"
import * as awarenessProtocol from "y-protocols/awareness"

import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import * as map from 'lib0/map'

import * as eventloop from 'lib0/eventloop'
import type { WebSocket } from 'ws'
import type { IncomingMessage } from 'http'

import { callbackHandler, isCallbackSet } from './callback'

const CALLBACK_DEBOUNCE_WAIT = parseInt(process.env.CALLBACK_DEBOUNCE_WAIT || '2000')
const CALLBACK_DEBOUNCE_MAXWAIT = parseInt(process.env.CALLBACK_DEBOUNCE_MAXWAIT || '10000')

const debouncer = eventloop.createDebouncer(CALLBACK_DEBOUNCE_WAIT, CALLBACK_DEBOUNCE_MAXWAIT)

const wsReadyStateConnecting = 0
const wsReadyStateOpen = 1
const wsReadyStateClosing = 2 // eslint-disable-line
const wsReadyStateClosed = 3 // eslint-disable-line

// disable gc when using snapshots!
const gcEnabled = process.env.GC !== 'false' && process.env.GC !== '0'
// const persistenceDir = process.env.YPERSISTENCE

interface PersistenceLayer {
    bindState: (docname: string, doc: WSSharedDoc) => void
    writeState: (docname: string, doc: WSSharedDoc) => Promise<void>
    provider: unknown
}

let persistence: PersistenceLayer | null = null

export const setPersistence = (persistence_: PersistenceLayer | null): void => {
    persistence = persistence_
}

export const getPersistence = (): PersistenceLayer | null => persistence

export const docs = new Map<string, WSSharedDoc>()

const messageSync = 0
const messageAwareness = 1
// const messageAuth = 2

interface AwarenessChanges {
    added: number[]
    updated: number[]
    removed: number[]
}

const updateHandler = (update: Uint8Array, _origin: unknown, doc: WSSharedDoc, _tr: unknown): void => {
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, messageSync)
    syncProtocol.writeUpdate(encoder, update)
    const message = encoding.toUint8Array(encoder)
    doc.conns.forEach((_, conn) => send(doc, conn, message))
}

type ContentInitializer = (ydoc: Y.Doc) => Promise<void>

let contentInitializor: ContentInitializer = (_ydoc: Y.Doc) => Promise.resolve()

/**
 * This function is called once every time a Yjs document is created. You can
 * use it to pull data from an external source or initialize content.
 */
export const setContentInitializor = (f: ContentInitializer): void => {
    contentInitializor = f
}

export class WSSharedDoc extends Y.Doc {
    name: string
    conns: Map<unknown, Set<number>>
    awareness: awarenessProtocol.Awareness
    whenInitialized: Promise<void>

    constructor(name: string) {
        super({ gc: gcEnabled })
        this.name = name
        this.conns = new Map()
        this.awareness = new awarenessProtocol.Awareness(this)
        this.awareness.setLocalState(null)

        const awarenessChangeHandler = (changes: AwarenessChanges, conn: unknown): void => {
            const changedClients = changes.added.concat(changes.updated, changes.removed)
            if (conn !== null) {
                const connControlledIDs = this.conns.get(conn)
                if (connControlledIDs !== undefined) {
                    changes.added.forEach(clientID => { connControlledIDs.add(clientID) })
                    changes.removed.forEach(clientID => { connControlledIDs.delete(clientID) })
                }
            }
            // broadcast awareness update
            const encoder = encoding.createEncoder()
            encoding.writeVarUint(encoder, messageAwareness)
            encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changedClients))
            const buff = encoding.toUint8Array(encoder)
            this.conns.forEach((_, c) => {
                send(this, c, buff)
            })
        }
        this.awareness.on('update', awarenessChangeHandler)
        this.on('update', updateHandler as any)
        if (isCallbackSet) {
            this.on('update', (_update: unknown, _origin: unknown, doc: unknown) => {
                debouncer(() => callbackHandler(doc as WSSharedDoc))
            })
        }
        this.whenInitialized = contentInitializor(this)
    }
}

/**
 * Gets a Y.Doc by name, whether in memory or on disk
 */
export const getYDoc = (docname: string, gc: boolean = true): WSSharedDoc => map.setIfUndefined(docs, docname, () => {
    const doc = new WSSharedDoc(docname)
    doc.gc = gc
    if (persistence !== null) {
        persistence.bindState(docname, doc)
    }
    docs.set(docname, doc)
    return doc
})

const messageListener = (conn: unknown, doc: WSSharedDoc, message: Uint8Array): void => {
    try {
        const encoder = encoding.createEncoder()
        const decoder = decoding.createDecoder(message)
        const messageType = decoding.readVarUint(decoder)
        switch (messageType) {
            case messageSync:
                encoding.writeVarUint(encoder, messageSync)
                syncProtocol.readSyncMessage(decoder, encoder, doc, conn)

                // If the `encoder` only contains the type of reply message and no
                // message, there is no need to send the message. When `encoder` only
                // contains the type of reply, its length is 1.
                if (encoding.length(encoder) > 1) {
                    send(doc, conn, encoding.toUint8Array(encoder))
                }
                break
            case messageAwareness: {
                awarenessProtocol.applyAwarenessUpdate(doc.awareness, decoding.readVarUint8Array(decoder), conn)
                break
            }
        }
    } catch (err) {
        console.error(err)
        // @ts-ignore
        doc.emit('error', [err])
    }
}

const closeConn = (doc: WSSharedDoc, conn: unknown): void => {
    if (doc.conns.has(conn)) {
        const controlledIds = doc.conns.get(conn)
        doc.conns.delete(conn)
        awarenessProtocol.removeAwarenessStates(doc.awareness, Array.from(controlledIds || []), null)
        if (doc.conns.size === 0 && persistence !== null) {
            // if persisted, we store state and destroy ydocument
            persistence.writeState(doc.name, doc).then(() => {
                doc.destroy()
            })
            docs.delete(doc.name)
        }
    }
    ; (conn as any).close()
}

const send = (doc: WSSharedDoc, conn: unknown, m: Uint8Array): void => {
    const wsConn = conn as any
    if (wsConn.readyState !== wsReadyStateConnecting && wsConn.readyState !== wsReadyStateOpen) {
        closeConn(doc, conn)
    }
    try {
        wsConn.send(m, {}, (err: Error | null) => { err != null && closeConn(doc, conn) })
    } catch (e) {
        closeConn(doc, conn)
    }
}

const pingTimeout = 30000

interface SetupOptions {
    docName?: string
    gc?: boolean
}

export const setupWSConnection = (conn: any, req: IncomingMessage, { docName = (req.url || '').slice(1).split('?')[0], gc = true }: SetupOptions = {}): void => {
    conn.binaryType = 'arraybuffer'
    // get doc, initialize if it does not exist yet
    const doc = getYDoc(docName, gc)
    doc.conns.set(conn, new Set())
    // listen and reply to events
    conn.on('message', (message: ArrayBuffer) => messageListener(conn, doc, new Uint8Array(message)))

    // Check if connection is still alive
    let pongReceived = true
    const pingInterval = setInterval(() => {
        if (!pongReceived) {
            if (doc.conns.has(conn)) {
                closeConn(doc, conn)
            }
            clearInterval(pingInterval)
        } else if (doc.conns.has(conn)) {
            pongReceived = false
            try {
                conn.ping()
            } catch (e) {
                closeConn(doc, conn)
                clearInterval(pingInterval)
            }
        }
    }, pingTimeout)
    conn.on('close', () => {
        closeConn(doc, conn)
        clearInterval(pingInterval)
    })
    conn.on('pong', () => {
        pongReceived = true
    })
    // put the following in a variables in a block so the interval handlers don't keep in in
    // scope
    {
        // send sync step 1
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, messageSync)
        syncProtocol.writeSyncStep1(encoder, doc)
        send(doc, conn, encoding.toUint8Array(encoder))
        const awarenessStates = doc.awareness.getStates()
        if (awarenessStates.size > 0) {
            const encoder = encoding.createEncoder()
            encoding.writeVarUint(encoder, messageAwareness)
            encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(doc.awareness, Array.from(awarenessStates.keys())))
            send(doc, conn, encoding.toUint8Array(encoder))
        }
    }
}