const express = require("express")
const sprintRouter = express.Router()
const { UserAuth } = require("../middlewares/auth")
const { sprintLimiter } = require("../middlewares/rateLimit")
const User = require("../models/user")
const Sprint = require("../models/sprint")
const ConnectionRequest = require("../models/connectionRequest")
const { VISIBLE_FILTER, HIDDEN_FILTER } = require("../utils/visibility")
const { getHiddenIds, isBlocked } = require("../utils/block")

const { DAY_MS, DURATIONS, OPEN_STATUSES, MIN_TASKS, MAX_TASKS, MAX_GOAL, MAX_TASK_TEXT, MAX_CHECK_IN, isLink } = Sprint
const PARTNER_SAFE_DATA = "firstName lastName username photoUrl"
const MAX_PENDING_INVITES = 10
const OPEN_MESSAGE = "You already have an open sprint with this person"
const CAP_MESSAGE = `You can have at most ${MAX_PENDING_INVITES} unanswered invitations. Cancel one first`

const isObjectId = (value) => typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const hasOnly = (value, fields) => isPlainObject(value) && Object.keys(value).every((field) => fields.includes(field))
const isText = (value, max) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= max
const memberFilter = (userId) => ({ $or: [{ inviterId: userId }, { inviteeId: userId }] })

// the members of the matching sprints who are minors or suspended. Their sprints are kept,
// but hidden from the others
const getUnseenIds = async (filter) => {
    const memberIds = (await Promise.all([
        Sprint.distinct("inviterId", filter),
        Sprint.distinct("inviteeId", filter)
    ])).flat()
    return User.find({ _id: { $in: memberIds }, ...HIDDEN_FILTER }).distinct("_id")
}

// whose sprints the user may not see: minors and suspended users among the matching ones,
// and everyone across a block
const getHiddenMemberIds = async (userId, filter) =>
    (await Promise.all([getUnseenIds(filter), getHiddenIds(userId)])).flat()

const populateMembers = (query) => query
    .populate("inviterId", PARTNER_SAFE_DATA)
    .populate("inviteeId", PARTNER_SAFE_DATA)
    .lean()

// what a member sees. `sprint` has its members populated; a deleted one is null
const serialize = (sprint, userId) => {
    const isMe = (id) => Boolean(id) && userId.equals(id)
    const isInviter = isMe(sprint.inviterId?._id)
    const partner = isInviter ? sprint.inviteeId : sprint.inviterId
    return {
        _id: sprint._id,
        status: sprint.status,
        goal: sprint.goal,
        durationDays: sprint.durationDays,
        isInviter,
        partner: partner
            ? {
                _id: partner._id,
                firstName: partner.firstName,
                lastName: partner.lastName,
                username: partner.username,
                photoUrl: partner.photoUrl
            }
            : null,
        tasks: sprint.tasks.map(({ _id, text, done, ownerId }) => ({ _id, text, done, isMine: isMe(ownerId) })),
        checkIns: sprint.checkIns.map(({ _id, text, createdAt, userId: author }) => ({ _id, text, createdAt, isMine: isMe(author) })),
        startsAt: sprint.startsAt ?? null,
        endsAt: sprint.endsAt ?? null,
        finishedAt: sprint.finishedAt ?? null,
        leftByMe: isMe(sprint.leftBy),
        confirmedByMe: sprint.shippedBy.some(isMe),
        confirmedByPartner: sprint.shippedBy.some((id) => !isMe(id)),
        resultUrl: sprint.resultUrl ?? null,
        hasUnseenAnswer: isInviter && Boolean(sprint.unseenAnswerAt),
        createdAt: sprint.createdAt
    }
}

const load = async (id, userId) => {
    const sprint = await populateMembers(Sprint.findOne({ _id: id, ...memberFilter(userId) }))
    return sprint && serialize(sprint, userId)
}

const fail = (res, status, message) => res.status(status).json({ message })
const notFound = (res) => fail(res, 404, "Sprint not found")

const handle = (handler) => async (req, res) => {
    try {
        await handler(req, res)
    } catch (err) {
        fail(res, 400, err.message)
    }
}

// for the routes of one sprint: checks the id and applies any expiry before it is used
const withSprint = (handler) => handle(async (req, res) => {
    const { id } = req.params
    if (!isObjectId(id)) {
        return fail(res, 400, "Invalid sprint id")
    }
    const hiddenIds = await getHiddenMemberIds(req.user._id, { _id: id })
    const hidden = hiddenIds.length && await Sprint.exists({
        _id: id, $or: [{ inviterId: { $in: hiddenIds } }, { inviteeId: { $in: hiddenIds } }]
    })
    if (hidden) {
        return notFound(res)
    }
    await Sprint.expireOverdue({ _id: id })
    await handler(req, res, id, req.user._id)
})

// Changes a sprint in one conditional update, so that concurrent requests can't
// both pass a check. `who` is the only member allowed to, or any member
const change = async (res, { id, userId, who, status, where, update, options, message, conflict }) => {
    const filter = { _id: id, status, ...(who ? { [who]: userId } : memberFilter(userId)), ...where }
    if (status === "active") {
        filter.endsAt = { $gte: Sprint.getExpiryCutoff() }
    }
    const { matchedCount } = await Sprint.updateOne(filter, update, options)
    const sprint = await Sprint.findOne({ _id: id, ...memberFilter(userId) }).lean()
    if (!sprint) {
        return notFound(res)
    }
    if (!matchedCount) {
        if (who && !userId.equals(sprint[who])) {
            return fail(res, 403, "Only the other member of this sprint can do that")
        }
        return fail(res, 409, sprint.status === status && conflict ? conflict : `This sprint is ${sprint.status}`)
    }
    res.json({ message, data: await load(id, userId) })
}

const getInviteError = (body, userId) => {
    if (!hasOnly(body, ["userId", "goal", "durationDays", "tasks"])) {
        return "Invalid sprint"
    }
    if (!isObjectId(body.userId) || userId.equals(body.userId)) {
        return "Choose one of your connections"
    }
    if (!isText(body.goal, MAX_GOAL)) {
        return `The goal must be 1 to ${MAX_GOAL} characters`
    }
    if (!DURATIONS.includes(body.durationDays)) {
        return "The duration must be 3, 7 or 14 days"
    }
    const { tasks } = body
    if (!Array.isArray(tasks) || tasks.length < MIN_TASKS || tasks.length > MAX_TASKS) {
        return `Add ${MIN_TASKS} to ${MAX_TASKS} tasks`
    }
    const isTask = (task) => hasOnly(task, ["text", "assignee"])
        && isText(task.text, MAX_TASK_TEXT) && ["me", "partner"].includes(task.assignee)
    if (!tasks.every(isTask)) {
        return `Each task needs a text of 1 to ${MAX_TASK_TEXT} characters and an assignee, "me" or "partner"`
    }
    if (!["me", "partner"].every((who) => tasks.some((task) => task.assignee === who))) {
        return "Each of you needs at least one task"
    }
    return null
}

const countPendingInvites = (userId) => Sprint.countDocuments({ inviterId: userId, status: "invited" })

sprintRouter.post("/sprints", UserAuth, sprintLimiter, handle(async (req, res) => {
    const userId = req.user._id
    const invalid = getInviteError(req.body, userId)
    if (invalid) {
        return fail(res, 400, invalid)
    }
    const { goal, durationDays, tasks } = req.body
    const partnerId = req.body.userId.toLowerCase()
    const canInvite = async () => {
        const [connected, partnerAllowed, blocked] = await Promise.all([
            ConnectionRequest.exists({
                $or: [{ fromUserId: userId, toUserId: partnerId }, { fromUserId: partnerId, toUserId: userId }],
                status: "accepted"
            }),
            User.exists({ _id: partnerId, ...VISIBLE_FILTER }),
            isBlocked(userId, partnerId)
        ])
        return Boolean(connected && partnerAllowed && !blocked)
    }
    const refuse = () => fail(res, 403, "You can only start a sprint with a connection")
    if (!(await canInvite())) {
        return refuse()
    }

    const pairKey = Sprint.getPairKey(userId, partnerId)
    await Sprint.expireOverdue({ pairKey })
    if (await Sprint.exists({ pairKey, status: { $in: OPEN_STATUSES } })) {
        return fail(res, 409, OPEN_MESSAGE)
    }
    if (await countPendingInvites(userId) >= MAX_PENDING_INVITES) {
        return fail(res, 409, CAP_MESSAGE)
    }

    let sprint
    try {
        sprint = await Sprint.create({
            inviterId: userId,
            inviteeId: partnerId,
            pairKey,
            goal,
            durationDays,
            tasks: tasks.map(({ text, assignee }) => ({ text, ownerId: assignee === "me" ? userId : partnerId }))
        })
    } catch (err) {
        if (err.code === 11000) {
            return fail(res, 409, OPEN_MESSAGE)
        }
        throw err
    }
    // counted again, because invitations sent at the same time all pass the check above
    if (await countPendingInvites(userId) > MAX_PENDING_INVITES) {
        await Sprint.deleteOne({ _id: sprint._id, status: "invited" })
        return fail(res, 409, CAP_MESSAGE)
    }
    // and the connection, because a block or unmatch made meanwhile had no sprint to cancel yet
    if (!(await canInvite())) {
        await Sprint.deleteOne({ _id: sprint._id })
        return refuse()
    }
    res.status(201).json({ message: "Invitation sent", data: await load(sprint._id, userId) })
}))

sprintRouter.get("/sprints", UserAuth, handle(async (req, res) => {
    const userId = req.user._id
    const { before } = req.query
    if (before !== undefined && !isObjectId(before)) {
        return fail(res, 400, "Invalid before cursor")
    }
    let limit = parseInt(req.query.limit)
    limit = Number.isNaN(limit) ? 20 : Math.min(Math.max(limit, 1), 50)

    await Sprint.expireOverdue(memberFilter(userId))
    const hiddenIds = await getHiddenMemberIds(userId, memberFilter(userId))
    const filter = { ...memberFilter(userId), inviterId: { $nin: hiddenIds }, inviteeId: { $nin: hiddenIds } }
    if (before) {
        filter._id = { $lt: before }
    }
    // fetch one extra sprint to know whether older ones exist
    const sprints = await populateMembers(Sprint.find(filter).sort({ _id: -1 }).limit(limit + 1))
    const page = sprints.slice(0, limit)
    res.json({
        data: page.map((sprint) => serialize(sprint, userId)),
        nextCursor: sprints.length > limit ? page[page.length - 1]._id : null
    })
}))

sprintRouter.get("/sprints/:id", UserAuth, withSprint(async (req, res, id, userId) => {
    const data = await load(id, userId)
    if (!data) {
        return notFound(res)
    }
    res.json({ data })
}))

sprintRouter.post("/sprints/:id/accept", UserAuth, withSprint(async (req, res, id, userId) => {
    const found = await Sprint.findOne({ _id: id, inviteeId: userId }).select("durationDays").lean()
    const now = Date.now()
    await change(res, {
        id, userId, who: "inviteeId", status: "invited", message: "Sprint started",
        update: {
            status: "active", startsAt: new Date(now), endsAt: new Date(now + (found?.durationDays || 0) * DAY_MS),
            unseenAnswerAt: new Date(now)
        }
    })
}))

sprintRouter.post("/sprints/:id/decline", UserAuth, withSprint(async (req, res, id, userId) => {
    const now = new Date()
    await change(res, {
        id, userId, who: "inviteeId", status: "invited", message: "Invitation declined",
        update: { status: "declined", finishedAt: now, unseenAnswerAt: now }
    })
}))

// the inviter has seen the answer, so it is no longer a notification
sprintRouter.post("/sprints/:id/seen", UserAuth, withSprint(async (req, res, id, userId) => {
    const { matchedCount } = await Sprint.updateOne({ _id: id, inviterId: userId }, { $unset: { unseenAnswerAt: 1 } })
    if (!matchedCount) {
        return notFound(res)
    }
    res.json({ message: "Marked as seen" })
}))

sprintRouter.post("/sprints/:id/cancel", UserAuth, withSprint(async (req, res, id, userId) => {
    await change(res, {
        id, userId, who: "inviterId", status: "invited", message: "Invitation cancelled",
        update: { status: "cancelled", finishedAt: new Date() }
    })
}))

sprintRouter.post("/sprints/:id/leave", UserAuth, withSprint(async (req, res, id, userId) => {
    await change(res, {
        id, userId, status: "active", message: "You left the sprint",
        update: { status: "left", leftBy: userId, finishedAt: new Date() }
    })
}))

sprintRouter.patch("/sprints/:id/tasks/:taskId", UserAuth, withSprint(async (req, res, id, userId) => {
    const { taskId } = req.params
    if (!isObjectId(taskId) || !hasOnly(req.body, ["done"]) || typeof req.body.done !== "boolean") {
        return fail(res, 400, "Send {done: true} or {done: false}")
    }
    const { done } = req.body
    const sprint = await Sprint.findOne({ _id: id, ...memberFilter(userId) }).select("tasks").lean()
    if (!sprint) {
        return notFound(res)
    }
    // a task's owner never changes, so it is safe to check before the update
    const task = sprint.tasks.find((item) => item._id.equals(taskId))
    if (!task) {
        return fail(res, 404, "Task not found")
    }
    if (!userId.equals(task.ownerId)) {
        return fail(res, 403, "You can only tick off your own tasks")
    }
    await change(res, {
        id, userId, status: "active", message: "Task updated",
        where: { tasks: { $elemMatch: { _id: taskId, ownerId: userId } } },
        // confirmations were about the finished work, so reopening a task withdraws them
        update: { $set: { "tasks.$.done": done, ...(done ? {} : { shippedBy: [] }) } }
    })
}))

sprintRouter.post("/sprints/:id/check-ins", UserAuth, withSprint(async (req, res, id, userId) => {
    if (!hasOnly(req.body, ["text"]) || !isText(req.body.text, MAX_CHECK_IN)) {
        return fail(res, 400, `A check-in must be 1 to ${MAX_CHECK_IN} characters`)
    }
    const day = new Date().toISOString().slice(0, 10)
    await change(res, {
        id, userId, status: "active", message: "Checked in",
        where: { checkIns: { $not: { $elemMatch: { userId, day } } } },
        update: { $push: { checkIns: { userId, day, text: req.body.text.trim() } } },
        conflict: "You have already checked in today"
    })
}))

sprintRouter.post("/sprints/:id/ship", UserAuth, withSprint(async (req, res, id, userId) => {
    const body = req.body ?? {}
    if (!hasOnly(body, ["resultUrl"])) {
        return fail(res, 400, "Invalid request")
    }
    // an empty string means no link
    const resultUrl = typeof body.resultUrl === "string" ? body.resultUrl.trim() : body.resultUrl
    if (resultUrl !== undefined && resultUrl !== "" && !isLink(resultUrl)) {
        return fail(res, 400, "Links must be full http:// or https:// addresses")
    }
    await change(res, {
        id, userId, status: "active", message: "Confirmed",
        where: { tasks: { $not: { $elemMatch: { done: false } } } },
        // one update: whichever of two simultaneous confirmations is second sees the first
        update: [
            {
                $set: {
                    shippedBy: { $setUnion: [{ $ifNull: ["$shippedBy", []] }, [userId]] },
                    ...(resultUrl ? { resultUrl: { $literal: resultUrl } } : {})
                }
            },
            {
                $set: {
                    status: { $cond: [{ $gte: [{ $size: "$shippedBy" }, 2] }, "shipped", "$status"] },
                    finishedAt: { $cond: [{ $gte: [{ $size: "$shippedBy" }, 2] }, new Date(), "$$REMOVE"] }
                }
            }
        ],
        options: { updatePipeline: true },
        conflict: "All tasks must be done first"
    })
}))

module.exports = sprintRouter
