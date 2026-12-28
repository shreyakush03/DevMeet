const mongoose = require("mongoose")
const Sprint = require("../models/sprint")

const MAX_KUDOS_SHOWN = 3

const emptyRecord = () => ({ shipped: 0, total: 0, partners: 0, kudos: [] })

// the most received tags of each user. Counted in different people, so that one friend can't inflate them
const addKudos = async (records, ids, involved) => {
    const rows = await Sprint.aggregate([
        { $match: { ...involved, status: "shipped", "kudos.0": { $exists: true } } },
        { $unwind: "$kudos" },
        { $set: { member: { $cond: [{ $eq: ["$kudos.fromUserId", "$inviterId"] }, "$inviteeId", "$inviterId"] } } },
        { $match: { member: { $in: ids } } },
        { $unwind: "$kudos.tags" },
        { $group: { _id: { member: "$member", tag: "$kudos.tags" }, givers: { $addToSet: "$kudos.fromUserId" } } }
    ])
    for (const { _id: { member, tag }, givers } of rows) {
        records.get(String(member)).kudos.push({ tag, count: givers.length })
    }
    const rank = ({ tag }) => Sprint.KUDOS_TAGS.indexOf(tag)
    for (const record of records.values()) {
        record.kudos = record.kudos.sort((a, b) => b.count - a.count || rank(a) - rank(b)).slice(0, MAX_KUDOS_SHOWN)
    }
}

// each user's track record, in two queries for all of them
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
        records.set(String(_id), { shipped, total, partners: partners.length, kudos: [] })
    }
    await addKudos(records, ids, involved)
    return records
}

// user documents as the client gets them, each with its `sprintRecord`
const withSprintRecords = async (users) => {
    const records = await getSprintRecords(users.map((user) => user._id))
    return users.map((user) => ({ ...user.toJSON(), sprintRecord: records.get(String(user._id)) }))
}

module.exports = { getSprintRecords, withSprintRecords }
