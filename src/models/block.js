const mongoose = require("mongoose")

const userRef = { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }

const blockSchema = new mongoose.Schema({
    blockerId: userRef,
    blockedId: userRef
},
    {
        timestamps: true
    });

// one block per direction, even when two requests arrive at once
blockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true })
// who blocked a user, which is hidden from them as much as whom they blocked
blockSchema.index({ blockedId: 1 })

module.exports = mongoose.model("Block", blockSchema)
