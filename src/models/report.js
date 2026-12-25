const mongoose = require("mongoose")

const REASONS = ["spam", "harassment", "fake_profile", "inappropriate", "underage", "other"]
const MAX_DETAILS = 1000

const userRef = { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }

const reportSchema = new mongoose.Schema({
    reporterId: userRef,
    reportedId: userRef,
    reason: { type: String, required: true, enum: REASONS },
    details: { type: String, trim: true, maxlength: MAX_DETAILS },
    status: { type: String, required: true, enum: ["open", "closed"], default: "open" }
},
    {
        timestamps: true
    });

// the open ones, oldest first
reportSchema.index({ status: 1, createdAt: 1 })

module.exports = mongoose.model("Report", reportSchema)
Object.assign(module.exports, { REASONS, MAX_DETAILS })
