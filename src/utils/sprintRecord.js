const mongoose = require("mongoose")
const Sprint = require("../models/sprint")

const emptyRecord = () => ({ shipped: 0, total: 0, partners: 0 })

// each user's track record, in one query for all of them
const getSprintRecords = async (userIds) => {
    const records = new Map(userIds.map((id) => [String(id), emptyRecord()]))
    if (!records.size) {
        return records
    }
    // aggregations don't cast
    const ids = [...records.keys()].map((id) => new mongoose.Types.ObjectId(id))
    const involved = { $or: [{ inviterId: { $in: ids } }, { inviteeId: { $in: ids } }] }
    await Sprint.expireOverdue(involved)

    const rows = await Sprint.aggregate([
        { $match: { ...involved, status: { $in: ["shipped", "expired", "left"] } } },
        { $set: { member: ["$inviterId", "$inviteeId"] } },
        { $unwind: "$member" },
        { $match: { member: { $in: ids } } },
        {
            $group: {
                _id: "$member",
                shipped: { $sum: { $cond: [{ $eq: ["$status", "shipped"] }, 1, 0] } },
                // leaving only counts against the one who left
                total: { $sum: { $cond: [{ $or: [{ $ne: ["$status", "left"] }, { $eq: ["$leftBy", "$member"] }] }, 1, 0] } },
                partners: {
                    $addToSet: {
                        $cond: [
                            { $eq: ["$status", "shipped"] },
                            { $cond: [{ $eq: ["$member", "$inviterId"] }, "$inviteeId", "$inviterId"] },
                            "$$REMOVE"
                        ]
                    }
                }
            }
        }
    ])
    for (const { _id, shipped, total, partners } of rows) {
        records.set(String(_id), { shipped, total, partners: partners.length })
    }
    return records
}

// user documents as the client gets them, each with its `sprintRecord`
const withSprintRecords = async (users) => {
    const records = await getSprintRecords(users.map((user) => user._id))
    return users.map((user) => ({ ...user.toJSON(), sprintRecord: records.get(String(user._id)) }))
}

module.exports = { getSprintRecords, withSprintRecords }
