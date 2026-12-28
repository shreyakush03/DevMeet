const express = require("express")
const safetyRouter = express.Router()
const { UserAuth } = require("../middlewares/auth")
const { reportLimiter } = require("../middlewares/rateLimit")
const User = require("../models/user")
const Block = require("../models/block")
const Report = require("../models/report")
const ConnectionRequest = require("../models/connectionRequest")
const { isBlocked, cancelOpenSprint, blockUser } = require("../utils/block")
const { acceptedBetween } = require("../utils/connection")
const { emitParted } = require("../realtime")

const { REASONS, MAX_DETAILS } = Report
const BLOCKED_SAFE_DATA = "firstName lastName username photoUrl"
const REPORT_FIELDS = ["userId", "reason", "details", "block"]

const isObjectId = (value) => typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)

const fail = (res, status, message) => res.status(status).json({ message })
const invalidId = (res) => fail(res, 400, "Invalid userId")
const userNotFound = (res) => fail(res, 404, "User not found")

const handle = (handler) => async (req, res) => {
    try {
        await handler(req, res)
    } catch (err) {
        // the name only: errors can quote personal data
        console.error("Safety request failed: " + err.name)
        fail(res, 500, "Please try again later")
    }
}

// only connections are told: for anyone else an "offline" would give the block away
const blockAndPart = async (userId, otherUserId) => {
    await blockUser(userId, otherUserId)
    if (await ConnectionRequest.exists(acceptedBetween(userId, otherUserId))) {
        emitParted(userId, otherUserId)
    }
}

// only the user's own blocks: who blocked them is never told
safetyRouter.get("/blocks", UserAuth, handle(async (req, res) => {
    const blocks = await Block.find({ blockerId: req.user._id })
        .sort({ createdAt: -1, _id: -1 })
        .populate("blockedId", BLOCKED_SAFE_DATA)
        .lean()
    // skip accounts that have since been deleted
    res.json({ data: blocks.map((block) => block.blockedId).filter(Boolean) })
}))

safetyRouter.post("/blocks", UserAuth, handle(async (req, res) => {
    const { userId } = req.body || {}
    if (!isObjectId(userId)) {
        return invalidId(res)
    }
    if (req.user._id.equals(userId)) {
        return fail(res, 400, "You can't block yourself")
    }
    if (!(await User.exists({ _id: userId }))) {
        return userNotFound(res)
    }
    await blockAndPart(req.user._id, userId)
    res.json({ message: "User blocked" })
}))

safetyRouter.delete("/blocks/:userId", UserAuth, handle(async (req, res) => {
    const { userId } = req.params
    if (!isObjectId(userId)) {
        return invalidId(res)
    }
    await Block.deleteOne({ blockerId: req.user._id, blockedId: userId })
    res.json({ message: "User unblocked" })
}))

// unmatch. The messages are kept, but only connections can read them
safetyRouter.delete("/connections/:userId", UserAuth, handle(async (req, res) => {
    const userId = req.user._id
    const otherUserId = req.params.userId
    if (!isObjectId(otherUserId)) {
        return invalidId(res)
    }
    const accepted = acceptedBetween(userId, otherUserId)
    const [connected, blocked] = await Promise.all([
        ConnectionRequest.exists(accepted),
        isBlocked(userId, otherUserId)
    ])
    if (!connected || blocked) {
        return fail(res, 404, "Connection not found")
    }
    // the sprint first, so that a failure leaves the connection to try again with
    await cancelOpenSprint(userId, otherUserId)
    // rejected rows stay, which keeps the two out of each other's feed
    await ConnectionRequest.updateMany(accepted, { status: "rejected" })
    emitParted(userId, otherUserId)
    res.json({ message: "Connection removed" })
}))

const getReportError = (body) => {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return "Send a JSON object with userId and reason"
    }
    const unknown = Object.keys(body).find((field) => !REPORT_FIELDS.includes(field))
    if (unknown !== undefined) {
        return "Unknown field: " + unknown.slice(0, 50)
    }
    const { userId, reason, details, block } = body
    if (!isObjectId(userId)) {
        return "Invalid userId"
    }
    if (!REASONS.includes(reason)) {
        return "The reason must be one of " + REASONS.join(", ")
    }
    if (details !== undefined && (typeof details !== "string" || details.trim().length > MAX_DETAILS)) {
        return `The details must be text of up to ${MAX_DETAILS} characters`
    }
    if (reason === "other" && !details?.trim()) {
        return "Tell us what happened in the details"
    }
    if (block !== undefined && typeof block !== "boolean") {
        return "block must be true or false"
    }
    return null
}

// works across a block too, and the reported person is never told
safetyRouter.post("/reports", UserAuth, reportLimiter, handle(async (req, res) => {
    const invalid = getReportError(req.body)
    if (invalid) {
        return fail(res, 400, invalid)
    }
    const { userId, reason, details, block } = req.body
    if (req.user._id.equals(userId)) {
        return fail(res, 400, "You can't report yourself")
    }
    if (!(await User.exists({ _id: userId }))) {
        return userNotFound(res)
    }
    // blocked first: a retry after a failure then can't leave two reports
    if (block) {
        await blockAndPart(req.user._id, userId)
    }
    await Report.create({ reporterId: req.user._id, reportedId: userId, reason, details: details?.trim() || undefined })
    res.status(201).json({ message: "Report sent. Thank you" })
}))

module.exports = safetyRouter
