const express = require("express")
const projectRouter = express.Router()
const { UserAuth } = require("../middlewares/auth")
const User = require("../models/user")
const Project = require("../models/project")
const ConnectionRequest = require("../models/connectionRequest")
const { isVerificationRequired } = require("../utils/verification")
const { VISIBLE_ADULT_FILTER } = require("../utils/visibility")
const { getHiddenIds } = require("../utils/block")

const EDITABLE_FIELDS = ["title", "description", "techStack", "repoUrl", "liveUrl"]
const OWNER_SAFE_DATA = "firstName lastName username photoUrl"

const isObjectId = (value) => typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)

// only known fields, so that nobody can set the owner
const hasOnlyEditableFields = (body) => Boolean(body) && Object.keys(body).length > 0
    && Object.keys(body).every((field) => EDITABLE_FIELDS.includes(field))

const getConnectionIds = async (userId) => {
    const connections = await ConnectionRequest.find({
        $or: [{ fromUserId: userId }, { toUserId: userId }],
        status: "accepted"
    }).select("fromUserId toUserId").lean()
    return connections.map(({ fromUserId, toUserId }) => fromUserId.equals(userId) ? toUserId : fromUserId)
}

// projects of the user's connections and of everyone with a public account, newest first.
// Only those of adults who aren't suspended, and none across a block
projectRouter.get("/feed/projects", UserAuth, async (req, res) => {
    try {
        const userId = req.user._id
        const { before } = req.query
        if (before !== undefined && !isObjectId(before)) {
            return res.status(400).json({ message: "Invalid before cursor" })
        }
        let limit = parseInt(req.query.limit)
        limit = Number.isNaN(limit) ? 10 : Math.min(Math.max(limit, 1), 50)

        const publicFilter = { isPublic: true, _id: { $ne: userId } }
        if (isVerificationRequired()) {
            // not equal to false, so that users without the field stay
            publicFilter.emailVerified = { $ne: false }
        }
        const [connectionIds, hiddenIds] = await Promise.all([getConnectionIds(userId), getHiddenIds(userId)])
        const ownerIds = await User.find({
            ...VISIBLE_ADULT_FILTER,
            _id: { $nin: hiddenIds },
            $or: [{ _id: { $in: connectionIds } }, publicFilter]
        }).distinct("_id")

        const filter = { ownerId: { $in: ownerIds } }
        if (before) {
            filter._id = { $lt: before }
        }
        // fetch one extra project to know whether older ones exist
        const projects = await Project.find(filter)
            .sort({ _id: -1 })
            .limit(limit + 1)
            .populate("ownerId", OWNER_SAFE_DATA)
            .lean()

        const page = projects.slice(0, limit)
        const connected = new Set(connectionIds.map(String))
        res.json({
            data: page
                // skip projects whose owner has since been deleted
                .filter((project) => project.ownerId)
                .map(({ ownerId: owner, ...project }) => ({
                    ...project,
                    owner,
                    isConnection: connected.has(String(owner._id))
                })),
            nextCursor: projects.length > limit ? page[page.length - 1]._id : null
        })
    } catch (err) {
        res.status(400).json({ message: err.message })
    }
})

projectRouter.get("/projects/mine", UserAuth, async (req, res) => {
    try {
        res.json({ data: await Project.find({ ownerId: req.user._id }).sort({ _id: -1 }) })
    } catch (err) {
        res.status(400).json({ message: err.message })
    }
})

projectRouter.post("/projects", UserAuth, async (req, res) => {
    try {
        if (!hasOnlyEditableFields(req.body)) {
            return res.status(400).json({ message: "Invalid project" })
        }
        const data = await Project.create({ ...req.body, ownerId: req.user._id })
        res.status(201).json({ message: "Project added", data })
    } catch (err) {
        res.status(400).json({ message: err.message })
    }
})

projectRouter.patch("/projects/:projectId", UserAuth, async (req, res) => {
    try {
        const { projectId } = req.params
        if (!isObjectId(projectId) || !hasOnlyEditableFields(req.body)) {
            return res.status(400).json({ message: "Invalid project" })
        }
        // someone else's project is answered like a missing one
        const project = await Project.findOne({ _id: projectId, ownerId: req.user._id })
        if (!project) {
            return res.status(404).json({ message: "Project not found" })
        }
        project.set(req.body)
        await project.save()
        res.json({ message: "Project updated", data: project })
    } catch (err) {
        res.status(400).json({ message: err.message })
    }
})

projectRouter.delete("/projects/:projectId", UserAuth, async (req, res) => {
    try {
        const { projectId } = req.params
        if (!isObjectId(projectId)) {
            return res.status(400).json({ message: "Invalid project" })
        }
        const { deletedCount } = await Project.deleteOne({ _id: projectId, ownerId: req.user._id })
        if (!deletedCount) {
            return res.status(404).json({ message: "Project not found" })
        }
        res.json({ message: "Project deleted" })
    } catch (err) {
        res.status(400).json({ message: err.message })
    }
})

module.exports = projectRouter;
