const mongoose = require("mongoose")
const validator = require("validator")

const DAY_MS = 24 * 60 * 60 * 1000
const GRACE_MS = 2 * DAY_MS
const DURATIONS = [3, 7, 14]
const STATUSES = ["invited", "active", "declined", "cancelled", "left", "expired", "shipped"]
const OPEN_STATUSES = ["invited", "active"]
const MIN_TASKS = 2
const MAX_TASKS = 10
const MAX_GOAL = 120
const MAX_TASK_TEXT = 200
const MAX_CHECK_IN = 500
const MAX_URL = 500
const EXTENSION_DAYS = [1, 3, 7]
const MAX_EXTENSIONS = 2
// positive and fixed, with no free text, so that kudos can't be used to abuse anyone
const KUDOS_TAGS = ["reliable", "communicator", "problemSolver", "cleanCode", "creative", "helpful"]
const MAX_KUDOS_TAGS = 3

const userRef = { type: mongoose.Schema.Types.ObjectId, ref: "User" }

// http(s) only, as for project links: a javascript: address would run in the reader's page
const isLink = (value) => typeof value === "string" && value.length <= MAX_URL
    && validator.isURL(value, { protocols: ["http", "https"], require_protocol: true })

const taskSchema = new mongoose.Schema({
    text: { type: String, required: true, trim: true, maxlength: MAX_TASK_TEXT },
    ownerId: { ...userRef, required: true },
    done: { type: Boolean, default: false }
})

const checkInSchema = new mongoose.Schema({
    userId: { ...userRef, required: true },
    text: { type: String, required: true, trim: true, maxlength: MAX_CHECK_IN },
    // UTC, "YYYY-MM-DD": one check-in per user per day
    day: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
})

// the latest request for more time. An accepted one is removed
const extensionSchema = new mongoose.Schema({
    requestedBy: { ...userRef, required: true },
    days: { type: Number, required: true, enum: EXTENSION_DAYS },
    status: { type: String, required: true, enum: ["pending", "declined"] },
    requestedAt: { type: Date, required: true }
}, { _id: false })

const kudosSchema = new mongoose.Schema({
    fromUserId: { ...userRef, required: true },
    tags: [{ type: String, enum: KUDOS_TAGS }]
}, { _id: false })

const sprintSchema = new mongoose.Schema({
    inviterId: { ...userRef, required: true },
    inviteeId: { ...userRef, required: true },
    // the same whichever side invited
    pairKey: { type: String, required: true },
    goal: { type: String, required: true, trim: true, maxlength: MAX_GOAL },
    durationDays: { type: Number, required: true, enum: DURATIONS },
    tasks: {
        type: [taskSchema],
        validate: {
            validator(tasks) {
                return tasks.length >= MIN_TASKS && tasks.length <= MAX_TASKS
                    && [this.inviterId, this.inviteeId].every((id) => tasks.some((task) => task.ownerId?.equals(id)))
            },
            message: "A sprint needs 2 to 10 tasks, with at least one for each member"
        }
    },
    checkIns: [checkInSchema],
    extension: extensionSchema,
    // accepted ones
    extensionsUsed: { type: Number, default: 0 },
    // who has asked on which UTC day: once a day each, also after a decline or a withdrawal
    extensionRequests: [{ _id: false, userId: userRef, day: String }],
    // one entry from each member at most
    kudos: [kudosSchema],
    status: { type: String, required: true, enum: STATUSES, default: "invited" },
    startsAt: Date,
    endsAt: Date,
    finishedAt: Date,
    leftBy: userRef,
    // when the invitee answered. Removed once the inviter has seen it
    unseenAnswerAt: Date,
    // who has confirmed that it shipped
    shippedBy: [userRef],
    resultUrl: {
        type: String,
        validate: { validator: isLink, message: "Links must be full http:// or https:// addresses" }
    }
},
    {
        timestamps: true
    });

// one open sprint per pair, even when two requests arrive at once
sprintSchema.index({ pairKey: 1 }, { unique: true, partialFilterExpression: { status: { $in: OPEN_STATUSES } } })
// a member's sprints, newest first
sprintSchema.index({ inviterId: 1, _id: -1 })
sprintSchema.index({ inviteeId: 1, _id: -1 })
// notifications for the inviter
sprintSchema.index({ inviterId: 1, unseenAnswerAt: -1 }, { partialFilterExpression: { unseenAnswerAt: { $exists: true } } })
// track records, expiry and the invitation cap
sprintSchema.index({ inviterId: 1, status: 1 })
sprintSchema.index({ inviteeId: 1, status: 1 })

sprintSchema.statics.getPairKey = (a, b) => [String(a), String(b)].sort().join("_")

// active sprints that ended before this are expired
sprintSchema.statics.getExpiryCutoff = () => new Date(Date.now() - GRACE_MS)

// there is no scheduled job: whoever is about to rely on a status calls this first
sprintSchema.statics.expireOverdue = function (filter) {
    return this.updateMany(
        { ...filter, status: "active", endsAt: { $lt: this.getExpiryCutoff() } },
        [{ $set: { status: "expired", finishedAt: { $add: ["$endsAt", GRACE_MS] } } }],
        { updatePipeline: true }
    )
}

module.exports = mongoose.model("Sprint", sprintSchema)
Object.assign(module.exports, {
    DAY_MS, GRACE_MS, DURATIONS, OPEN_STATUSES,
    MIN_TASKS, MAX_TASKS, MAX_GOAL, MAX_TASK_TEXT, MAX_CHECK_IN, isLink,
    EXTENSION_DAYS, MAX_EXTENSIONS, KUDOS_TAGS, MAX_KUDOS_TAGS
})
