const express = require("express")
const chatRouter = express.Router()
const { UserAuth } = require("../middlewares/auth")
const ConnectionRequest = require("../models/connectionRequest")
const Message = require("../models/message")
const User = require("../models/user")
const { HIDDEN_FILTER } = require("../utils/visibility")
const { getUnreadConversations } = require("../utils/unread")
const { isBlocked } = require("../utils/block")

const MAX_TEXT_LENGTH = 2000

const isObjectId = (value) => typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)

// only users with an accepted connection request can chat, nobody with a minor or a
// suspended user, and nobody across a block
const isConnected = async (userId, otherUserId) => {
    const [connection, hidden, blocked] = await Promise.all([
        ConnectionRequest.exists({
            $or: [
                { fromUserId: userId, toUserId: otherUserId },
                { fromUserId: otherUserId, toUserId: userId }
            ],
            status: "accepted"
        }),
        User.exists({ _id: otherUserId, ...HIDDEN_FILTER }),
        isBlocked(userId, otherUserId)
    ])
    return Boolean(connection) && !hidden && !blocked
}

// before /chat/:userId, which would otherwise take "unread" for a userId
chatRouter.get("/chat/unread", UserAuth, async (req, res) => {
    try {
        const conversations = await getUnreadConversations(req.user._id)
        const data = conversations.map(({ user, count }) => ({ userId: user._id, count }))
        res.json({ data, total: data.reduce((sum, { count }) => sum + count, 0) })
    } catch (err) {
        res.status(400).send("Error : " + err.message)
    }
})

chatRouter.post("/chat/:userId/read", UserAuth, async (req, res) => {
    try {
        const loggedInUserId = req.user._id;
        const otherUserId = req.params.userId;
        const { upTo } = req.body || {};

        if (!isObjectId(otherUserId)) {
            return res.status(400).json({ message: "Invalid userId" })
        }
        if (!isObjectId(upTo)) {
            return res.status(400).json({ message: "Invalid upTo" })
        }
        if (!(await isConnected(loggedInUserId, otherUserId))) {
            return res.status(403).json({ message: "You can only chat with your connections" })
        }

        // only received messages, and none newer than upTo. updatedAt is kept,
        // because the sender sees it
        await Message.updateMany(
            { fromUserId: otherUserId, toUserId: loggedInUserId, unread: true, _id: { $lte: upTo } },
            { $unset: { unread: 1 } },
            { timestamps: false }
        )
        res.json({ message: "Messages marked as read" })
    } catch (err) {
        res.status(400).send("Error : " + err.message)
    }
})

chatRouter.post("/chat/:userId", UserAuth, async (req, res) => {
    try {
        const fromUserId = req.user._id;
        const toUserId = req.params.userId;
        const { text } = req.body || {};

        if (!isObjectId(toUserId)) {
            return res.status(400).json({ message: "Invalid userId" })
        }
        if (typeof text !== "string" || !text.trim() || text.trim().length > MAX_TEXT_LENGTH) {
            return res.status(400).json({
                message: "Text must be between 1 and " + MAX_TEXT_LENGTH + " characters"
            })
        }
        if (!(await isConnected(fromUserId, toUserId))) {
            return res.status(403).json({ message: "You can only chat with your connections" })
        }

        const data = await Message.create({ fromUserId, toUserId, text, unread: true })
        res.status(201).json({ message: "Message sent", data })
    } catch (err) {
        res.status(400).send("Error : " + err.message)
    }
})

chatRouter.get("/chat/:userId", UserAuth, async (req, res) => {
    try {
        const loggedInUserId = req.user._id;
        const otherUserId = req.params.userId;
        const { before } = req.query;

        if (!isObjectId(otherUserId)) {
            return res.status(400).json({ message: "Invalid userId" })
        }
        if (before !== undefined && !isObjectId(before)) {
            return res.status(400).json({ message: "Invalid before cursor" })
        }
        if (!(await isConnected(loggedInUserId, otherUserId))) {
            return res.status(403).json({ message: "You can only chat with your connections" })
        }

        let limit = parseInt(req.query.limit);
        limit = Number.isNaN(limit) ? 20 : Math.min(Math.max(limit, 1), 50);

        const filter = {
            $or: [
                { fromUserId: loggedInUserId, toUserId: otherUserId },
                { fromUserId: otherUserId, toUserId: loggedInUserId }
            ]
        }
        if (before) {
            filter._id = { $lt: before }
        }

        // fetch one extra message to know whether older ones exist
        const messages = await Message.find(filter)
            .sort({ _id: -1 })
            .limit(limit + 1)

        const hasMore = messages.length > limit
        const data = messages.slice(0, limit).reverse()

        res.json({ data, nextCursor: hasMore ? data[0]._id : null })
    } catch (err) {
        res.status(400).send("Error : " + err.message)
    }
})

module.exports = chatRouter;
