const mongoose = require("mongoose")

// uploaded profile photos, apart from the users so that no user query ever loads one
const PhotoSchema = mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        },
        // always a JPEG, already processed
        data: {
            type: Buffer,
            required: true
        }
    },
    { timestamps: true }
)

// one per user
PhotoSchema.index({userId:1}, {unique: true})

module.exports = mongoose.model("Photo", PhotoSchema)
