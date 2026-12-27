const express = require("express");
const { UserAuth } = require("../middlewares/auth");
const userRouter = express.Router();
const User = require("../models/user")

const ConnectionRequest = require("../models/connectionRequest")
const { isVerificationRequired } = require("../utils/verification")
const { getSprintRecords, withSprintRecords } = require("../utils/sprintRecord")
const { getFeedFilters } = require("../utils/feedFilter")
const { VISIBLE_ADULT_FILTER, VISIBLE_FILTER } = require("../utils/visibility")
const { getHiddenIds } = require("../utils/block")
const { getSkillPatterns, countSharedSkills, getSharedSkills } = require("../utils/skillMatch")

const USER_SAFE_DATA = "firstName lastName username photoUrl age gender about skills"

// a user who may not be shown is populated as null, like a deleted one
const populateVisible = (path) => ({ path, select: USER_SAFE_DATA, match: VISIBLE_FILTER })

userRouter.get("/user/requests/received",
    UserAuth,
    async (req, res) => {
        try {
            const loggedInUser = req.user;
            const connectionRequest = await ConnectionRequest.find({
                toUserId: loggedInUser._id,
                fromUserId: { $nin: await getHiddenIds(loggedInUser._id) },
                status: "interested"
            }).populate(populateVisible("fromUserId"))

            // skip requests whose sender is hidden or has since been deleted
            const rows = connectionRequest.filter((row) => row.fromUserId)
            const records = await getSprintRecords(rows.map((row) => row.fromUserId._id))

            res.json({
                message: "All the interested requests",
                data: rows.map((row) => ({
                    ...row.toJSON(),
                    fromUserId: { ...row.fromUserId.toJSON(), sprintRecord: records.get(String(row.fromUserId._id)) }
                }))
            })
        } catch (err) {
            res.status(400).send("Error :" + err.message)
        }
    }
);

userRouter.get("/user/connection",
    UserAuth,
    async (req, res) => {
        try {
            const loggedIn = req.user;
            // the user's own id is never among them, so this hides the other side only
            const hiddenIds = await getHiddenIds(loggedIn._id)
            const connectionRequest = await ConnectionRequest.find({
                fromUserId: { $nin: hiddenIds },
                toUserId: { $nin: hiddenIds },
                $or: [
                    { toUserId: loggedIn._id, status: "accepted" },
                    { fromUserId: loggedIn._id, status: "accepted" },
                ],
            })
                .populate(populateVisible("fromUserId"))
                .populate(populateVisible("toUserId"));

            // skip connections where either user is hidden or has since been deleted
            const data = connectionRequest
                .filter((row) => row.fromUserId && row.toUserId)
                .map((row) => {
                    if (row.fromUserId._id.toString() === loggedIn._id.toString()) {
                        return row.toUserId
                    }
                    return row.fromUserId
                })

            res.json({ data: await withSprintRecords(data) })



        } catch (err) {
            res.status(400).send("Error :" + err.message)
        }
    }
);

// one page of the users matching the filter: most skills in common first, then by _id.
// Sorted in the database, so that pages neither repeat nor skip anyone
const findFeedPage = async (filter, patterns, skip, limit) => {
    // aggregations don't cast
    const match = User.find(filter).cast()
    const rows = await User.aggregate([
        { $match: match },
        { $project: { shared: countSharedSkills(patterns) } },
        { $sort: { shared: -1, _id: 1 } },
        { $skip: skip },
        { $limit: limit }
    ])
    // loaded like any other user data, so that no private field can leak
    const users = await User.find({ _id: { $in: rows.map((row) => row._id) } }).select(USER_SAFE_DATA)
    const byId = new Map(users.map((user) => [String(user._id), user]))
    // without those deleted in between
    return rows.map((row) => byId.get(String(row._id))).filter(Boolean)
}

userRouter.get("/feed",
    UserAuth,
    async (req, res) => {
        try {

            const loggedInUser = req.user;

            const page = Math.max(parseInt(req.query.page) || 1, 1)
            let limit = parseInt(req.query.limit) || 10;
            limit = Math.min(Math.max(limit, 1), 50);

            const skip = (page - 1) * limit;

            // before the database is asked anything, as it throws on invalid parameters
            const searchFilters = getFeedFilters(req.query)

            const [connectionRequest, hiddenIds] = await Promise.all([
                ConnectionRequest.find({
                    $or: [{ fromUserId: loggedInUser._id }, { toUserId: loggedInUser._id }]
                })
                    .select("fromUserId  toUserId"),
                getHiddenIds(loggedInUser._id)
            ]);


            const hideUserFromFeed = new Set(hiddenIds.map(String));
            connectionRequest.forEach((req) => {
                hideUserFromFeed.add(req.fromUserId.toString());
                hideUserFromFeed.add(req.toUserId.toString())
            });

            const filters = [
                { _id: { $nin: Array.from(hideUserFromFeed) } },
                { _id: { $ne: loggedInUser._id } },
                VISIBLE_ADULT_FILTER,
                ...searchFilters
            ]
            if (isVerificationRequired()) {
                // not equal to false, so that users without the field stay
                filters.push({ emailVerified: { $ne: false } })
            }

            const patterns = getSkillPatterns(loggedInUser.skills)
            const users = await findFeedPage({ $and: filters }, patterns, skip, limit)
            const data = await withSprintRecords(users)
            res.json({
                data: data.map((user) => ({ ...user, sharedSkills: getSharedSkills(patterns, user.skills) }))
            })
        }
        catch (err) {
            res
                .status(400)
                .json({
                    message: err.message

                })
        }
    }
)

module.exports = userRouter;