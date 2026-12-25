const ConnectionRequest = require("../models/connectionRequest")
const Message = require("../models/message")
const User = require("../models/user")
const { NOT_MINOR_FILTER } = require("./age")

const USER_SAFE_DATA = "firstName lastName username photoUrl"

// the conversations with messages the user hasn't read, newest first, as {user, count, createdAt}.
// Senders who were deleted, are minors or are no longer connections are left out
const getUnreadConversations = async (userId) => {
    const unread = await Message.aggregate([
        { $match: { toUserId: userId, unread: true } },
        { $group: { _id: "$fromUserId", count: { $sum: 1 }, createdAt: { $max: "$createdAt" } } },
        { $sort: { createdAt: -1 } }
    ])
    if (!unread.length) {
        return []
    }

    const senderIds = unread.map((row) => row._id)
    const connections = await ConnectionRequest.find({
        $or: [
            { fromUserId: userId, toUserId: { $in: senderIds } },
            { fromUserId: { $in: senderIds }, toUserId: userId }
        ],
        status: "accepted"
    }).select("fromUserId toUserId").lean()
    const connectedIds = connections.map((c) => String(c.fromUserId) === String(userId) ? c.toUserId : c.fromUserId)
    const users = await User.find({ _id: { $in: connectedIds }, ...NOT_MINOR_FILTER }).select(USER_SAFE_DATA).lean()
    const usersById = new Map(users.map((user) => [String(user._id), user]))

    return unread
        .filter((row) => usersById.has(String(row._id)))
        .map(({ _id, count, createdAt }) => ({ user: usersById.get(String(_id)), count, createdAt }))
}

module.exports = { getUnreadConversations }
