const Block = require("../models/block")
const Sprint = require("../models/sprint")

// A block hides two people from each other whichever of them made it, so everything
// that shows users asks here

// everyone hidden from a user: those they blocked and those who blocked them
const getHiddenIds = async (userId) => {
    const blocks = await Block.find({ $or: [{ blockerId: userId }, { blockedId: userId }] })
        .select("blockerId blockedId")
        .lean()
    return blocks.map(({ blockerId, blockedId }) => String(blockerId) === String(userId) ? blockedId : blockerId)
}

const isBlocked = async (userId, otherUserId) => Boolean(await Block.exists({
    $or: [
        { blockerId: userId, blockedId: otherUserId },
        { blockerId: otherUserId, blockedId: userId }
    ]
}))

// cancelled rather than left, so that it counts against nobody's track record
const cancelOpenSprints = async (filter) => {
    // one that already ran out stays expired
    await Sprint.expireOverdue(filter)
    await Sprint.updateMany(
        { ...filter, status: { $in: Sprint.OPEN_STATUSES } },
        { $set: { status: "cancelled", finishedAt: new Date() }, $unset: { unseenAnswerAt: 1 } }
    )
}

// the key is made of lowercase ids, and a client may send them in capitals
const cancelOpenSprint = (userId, otherUserId) =>
    cancelOpenSprints({ pairKey: Sprint.getPairKey(userId, String(otherUserId).toLowerCase()) })

// can be repeated: an existing block stays as it is
const blockUser = async (blockerId, blockedId) => {
    try {
        await Block.updateOne({ blockerId, blockedId }, {}, { upsert: true })
    } catch (err) {
        // a simultaneous request added it first
        if (err.code !== 11000) {
            throw err
        }
    }
    await cancelOpenSprint(blockerId, blockedId)
}

module.exports = { getHiddenIds, isBlocked, cancelOpenSprint, cancelOpenSprints, blockUser }
