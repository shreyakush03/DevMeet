const ConnectionRequest = require("../models/connectionRequest")
const User = require("../models/user")
const { HIDDEN_FILTER } = require("./visibility")
const { isBlocked, getHiddenIds } = require("./block")

const isObjectId = (value) => typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)

// the accepted request between two users, whoever sent it
const acceptedBetween = (userId, otherUserId) => ({
    $or: [
        { fromUserId: userId, toUserId: otherUserId },
        { fromUserId: otherUserId, toUserId: userId }
    ],
    status: "accepted"
})

// only users with an accepted connection request can chat, nobody with a minor or a
// suspended user, and nobody across a block
const isConnected = async (userId, otherUserId) => {
    const [connection, hidden, blocked] = await Promise.all([
        ConnectionRequest.exists(acceptedBetween(userId, otherUserId)),
        User.exists({ _id: otherUserId, ...HIDDEN_FILTER }),
        isBlocked(userId, otherUserId)
    ])
    return Boolean(connection) && !hidden && !blocked
}

// the same rule for many at once, as id strings. among narrows it to these users
const getConnectionIds = async (userId, among) => {
    const rows = await ConnectionRequest.find({
        $or: [
            { fromUserId: userId, ...(among && { toUserId: { $in: among } }) },
            { toUserId: userId, ...(among && { fromUserId: { $in: among } }) }
        ],
        status: "accepted"
    }).select("fromUserId toUserId").lean()
    const ids = rows.map(({ fromUserId, toUserId }) => String(String(fromUserId) === String(userId) ? toUserId : fromUserId))
    const [hidden, blocked] = await Promise.all([
        User.find({ _id: { $in: ids }, ...HIDDEN_FILTER }).distinct("_id"),
        getHiddenIds(userId)
    ])
    const excluded = new Set([...hidden, ...blocked].map(String))
    return [...new Set(ids)].filter((id) => !excluded.has(id))
}

module.exports = { isObjectId, acceptedBetween, isConnected, getConnectionIds }
