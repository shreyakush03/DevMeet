const express = require("express")
const notificationRouter = express.Router()
const { UserAuth } = require("../middlewares/auth")
const Sprint = require("../models/sprint")
const ConnectionRequest = require("../models/connectionRequest")
const User = require("../models/user")
const { HIDDEN_FILTER } = require("../utils/visibility")
const { getUnreadConversations } = require("../utils/unread")
const { getHiddenIds } = require("../utils/block")

const MAX_LISTED = 10
const USER_SAFE_DATA = "firstName lastName username photoUrl"

const newest = (query, sort) => query.sort(sort).limit(MAX_LISTED).lean()

const fromSprint = (type, sprint, user, createdAt) => ({
    _id: sprint._id, type, user, goal: sprint.goal, durationDays: sprint.durationDays, createdAt
})

// Read from the sprints, requests and messages themselves, so that a notification can't outlive
// its cause. Only answers to the user's own invitations need a "seen" mark
notificationRouter.get("/notifications", UserAuth, async (req, res) => {
    try {
        const userId = req.user._id
        const invited = { inviteeId: userId, status: "invited" }
        const answered = { inviterId: userId, unseenAnswerAt: { $exists: true } }
        const requested = { toUserId: userId, status: "interested" }
        // requests for more time that are the user's to answer, grace period included
        const asked = {
            $or: [{ inviterId: userId }, { inviteeId: userId }],
            status: "active",
            endsAt: { $gte: Sprint.getExpiryCutoff() },
            "extension.status": "pending",
            "extension.requestedBy": { $ne: userId }
        }

        // minors, suspended users and those across a block are left out of the lists and the counts alike
        const [hiddenIds, ...others] = await Promise.all([
            getHiddenIds(userId),
            Sprint.distinct("inviterId", invited),
            Sprint.distinct("inviteeId", answered),
            Sprint.distinct("extension.requestedBy", asked),
            ConnectionRequest.distinct("fromUserId", requested)
        ])
        const unseenIds = await User.find({ _id: { $in: others.flat() }, ...HIDDEN_FILTER }).distinct("_id")
        const excluded = [...unseenIds, ...hiddenIds]
        invited.inviterId = { $nin: excluded }
        answered.inviteeId = { $nin: excluded }
        requested.fromUserId = { $nin: excluded }
        asked["extension.requestedBy"] = { $nin: [userId, ...excluded] }

        const [invitations, answers, extensions, requests, conversations, ...counts] = await Promise.all([
            newest(Sprint.find(invited).populate("inviterId", USER_SAFE_DATA), { _id: -1 }),
            newest(Sprint.find(answered).populate("inviteeId", USER_SAFE_DATA), { unseenAnswerAt: -1 }),
            newest(Sprint.find(asked).populate("extension.requestedBy", USER_SAFE_DATA), { "extension.requestedAt": -1 }),
            newest(ConnectionRequest.find(requested).populate("fromUserId", USER_SAFE_DATA), { _id: -1 }),
            getUnreadConversations(userId, hiddenIds),
            Sprint.countDocuments(invited),
            Sprint.countDocuments(answered),
            Sprint.countDocuments(asked),
            ConnectionRequest.countDocuments(requested)
        ])
        // the requests page leaves out deleted senders, so these could never be answered
        const answerable = requests.filter((request) => request.fromUserId)

        const data = [
            ...invitations.map((s) => fromSprint("sprintInvitation", s, s.inviterId, s.createdAt)),
            ...answers.map((s) => fromSprint(
                s.status === "declined" ? "sprintDeclined" : "sprintAccepted", s, s.inviteeId, s.unseenAnswerAt)),
            ...extensions.map((s) => ({
                ...fromSprint("sprintExtension", s, s.extension.requestedBy, s.extension.requestedAt),
                days: s.extension.days
            })),
            ...answerable.map((r) => ({ _id: r._id, type: "connectionRequest", user: r.fromUserId, createdAt: r.createdAt })),
            // one for each conversation, however many messages are unread
            ...conversations.map(({ user, count, createdAt }) => ({ _id: user._id, type: "message", user, count, createdAt }))
        ]
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, MAX_LISTED)
        const total = counts.reduce((sum, count) => sum + count, conversations.length)
            - (requests.length - answerable.length)
        res.json({ data, total })
    } catch (err) {
        res.status(400).json({ message: err.message })
    }
})

module.exports = notificationRouter
