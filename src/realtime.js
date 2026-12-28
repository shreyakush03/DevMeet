const { Server } = require("socket.io")
const cookieParser = require("cookie-parser")
const { readSession } = require("./middlewares/auth")
const { getAgeRefusal } = require("./utils/age")
const { isObjectId, isConnected, getConnectionIds } = require("./utils/connection")

// Instant messages, typing and online status. Who is online is kept in memory, so this
// works with one server process only

const MAX_PRESENCE_IDS = 200
// presence questions one socket may ask in each window
const PRESENCE_LIMIT = 10
const PRESENCE_WINDOW_MS = 10 * 1000

const room = (userId) => "user:" + String(userId).toLowerCase()

// the attached server. Without one, the helpers below do nothing
let io = null

const emitMessage = (message) => {
    if (io) {
        // as the REST answer spells it
        const data = JSON.parse(JSON.stringify(message))
        io.to(room(data.fromUserId)).to(room(data.toUserId)).emit("message", data)
    }
}

// to the reader's own tabs only: the sender must not learn that anything was read
const emitRead = (readerId, userId) => {
    io?.to(room(readerId)).emit("read", { userId: userId.toLowerCase() })
}

// for two connections who stop being that: each sees the other go offline
const emitParted = (userId, otherUserId) => {
    const [first, second] = [userId, otherUserId].map((id) => String(id).toLowerCase())
    io?.to(room(first)).emit("presence", { userId: second, online: false })
    io?.to(room(second)).emit("presence", { userId: first, online: false })
}

// after a sprint changed, to both members' tabs. The id only: each fetches what they may see
const emitSprint = (sprintId, memberIds) => {
    io?.to(memberIds.map(room)).emit("sprint", { sprintId: String(sprintId) })
}

// after sessionVersion went up. The device that made the change reconnects with its new cookie
const endSessions = (userId) => {
    io?.in(room(userId)).disconnectSockets(true)
}

// CORS doesn't apply to websockets, so another site could otherwise use the visitor's cookie
const isAllowedOrigin = ({ origin, host }) => {
    // not a browser
    if (origin === undefined || origin === process.env.FRONTEND_URL) {
        return true
    }
    // the same origin, behind a proxy
    return URL.canParse(origin) && new URL(origin).host === host
}

const isValidSession = async (token) => {
    const { user } = await readSession(token)
    return user && !getAgeRefusal(user.age) ? user : null
}

const attachRealtime = (server, { path = "/socket.io", graceMs = 5000, revalidateMs = 60 * 1000, typingMs = 1000 } = {}) => {
    const realtime = new Server(server, {
        path,
        cors: { origin: process.env.FRONTEND_URL, credentials: true },
        allowRequest: (req, callback) => callback(null, isAllowedOrigin(req.headers)),
        maxHttpBufferSize: 10 * 1000
    })
    // everyone announced as online, with the timer that will say otherwise once they left
    const online = new Map()
    let closed = false

    // errors by name only: they can quote personal data
    const report = (err) => console.error("Realtime failed: " + err.name)

    const announce = async (userId) => {
        const ids = await getConnectionIds(userId)
        if (ids.length && !closed) {
            // read now, so that a slow query can't send an outdated state
            realtime.to(ids.map(room)).emit("presence", { userId, online: online.has(userId) })
        }
    }

    realtime.use(async (socket, next) => {
        try {
            cookieParser()(socket.request, null, () => {})
            const { token } = socket.request.cookies
            const user = await isValidSession(token)
            if (user) {
                socket.data = { userId: String(user._id), token }
                return next()
            }
        } catch (err) {
            report(err)
        }
        next(new Error("Please login"))
    })

    realtime.on("connection", (socket) => {
        const { userId } = socket.data
        socket.join(room(userId))

        const isNew = !online.has(userId)
        clearTimeout(online.get(userId))
        online.set(userId, null)
        if (isNew) {
            announce(userId).catch(report)
        }

        let lastTyping = 0
        socket.on("typing", async (payload) => {
            const otherUserId = payload?.userId
            if (!isObjectId(otherUserId) || Date.now() - lastTyping < typingMs) {
                return
            }
            lastTyping = Date.now()
            try {
                // both ways, as this socket's user may have been hidden since the last revalidation
                if (await isConnected(userId, otherUserId) && await isConnected(otherUserId, userId)) {
                    realtime.to(room(otherUserId)).emit("typing", { userId })
                }
            } catch (err) {
                report(err)
            }
        })

        let windowStart = 0
        let asked = 0
        socket.on("presence", async (payload, ack) => {
            if (typeof ack !== "function" || !Array.isArray(payload?.userIds)) {
                return
            }
            if (Date.now() - windowStart >= PRESENCE_WINDOW_MS) {
                windowStart = Date.now()
                asked = 0
            }
            // unanswered: an empty answer would read as "all offline"
            if (++asked > PRESENCE_LIMIT) {
                return
            }
            try {
                const wanted = payload.userIds.slice(0, MAX_PRESENCE_IDS)
                    .filter(isObjectId)
                    .map((id) => id.toLowerCase())
                    .filter((id) => online.has(id))
                ack({ online: wanted.length ? await getConnectionIds(userId, wanted) : [] })
            } catch (err) {
                report(err)
            }
        })

        socket.on("disconnect", () => {
            if (closed || realtime.sockets.adapter.rooms.has(room(userId))) {
                return
            }
            // a reload or a short drop shouldn't show as leaving
            const timer = setTimeout(() => {
                online.delete(userId)
                announce(userId).catch(report)
            }, graceMs)
            timer.unref()
            online.set(userId, timer)
        })
    })

    // ends sessions that nothing here was told about: suspension (another process) and expiry
    const revalidation = setInterval(async () => {
        for (const socket of realtime.sockets.sockets.values()) {
            try {
                if (!(await isValidSession(socket.data.token))) {
                    socket.disconnect(true)
                }
            } catch (err) {
                // the database is unreachable: try again next time
                report(err)
            }
        }
    }, revalidateMs)
    revalidation.unref()

    const close = realtime.close.bind(realtime)
    realtime.close = (callback) => {
        closed = true
        clearInterval(revalidation)
        online.forEach(clearTimeout)
        online.clear()
        if (io === realtime) {
            io = null
        }
        return close(callback)
    }

    io = realtime
    return realtime
}

module.exports = { attachRealtime, emitMessage, emitRead, emitParted, emitSprint, endSessions }
