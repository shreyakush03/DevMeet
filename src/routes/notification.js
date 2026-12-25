const express = require("express")
const notificationRouter = express.Router()
const { UserAuth } = require("../middlewares/auth")
const Sprint = require("../models/sprint")
const ConnectionRequest = require("../models/connectionRequest")
const User = require("../models/user")
const { MINOR_FILTER } = require("../utils/age")
const { getUnreadConversations } = require("../utils/unread")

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

        // minors are left out of the lists and the counts alike
        const others = (await Promise.all([
            Sprint.distinct("inviterId", invited),
            Sprint.distinct("inviteeId", answered),
            ConnectionRequest.distinct("fromUserId", requested)
        ])).flat()
        const minorIds = await User.find({ _id: { $in: others }, ...MINOR_FILTER }).distinct("_id")
        invited.inviterId = { $nin: minorIds }
        answered.inviteeId = { $nin: minorIds }
        requested.fromUserId = { $nin: minorIds }

        const [invitations, answers, requests, conversations, ...counts] = await Promise.all([
            newest(Sprint.find(invited).populate("inviterId", USER_SAFE_DATA), { _id: -1 }),
            newest(Sprint.find(answered).populate("inviteeId", USER_SAFE_DATA), { unseenAnswerAt: -1 }),
            newest(ConnectionRequest.find(requested).populate("fromUserId", USER_SAFE_DATA), { _id: -1 }),
            getUnreadConversations(userId),
            Sprint.countDocuments(invited),
            Sprint.countDocuments(answered),
            ConnectionRequest.countDocuments(requested)
        ])
        // the requests page leaves out deleted senders, so these could never be answered
        const answerable = requests.filter((request) => request.fromUserId)

        const data = [
            ...invitations.map((s) => fromSprint("sprintInvitation", s, s.inviterId, s.createdAt)),
            ...answers.map((s) => fromSprint(
                s.status === "declined" ? "sprintDeclined" : "sprintAccepted", s, s.inviteeId, s.unseenAnswerAt)),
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
