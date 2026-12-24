const mongoose = require("mongoose")

const messageSchema = new mongoose.Schema({
    fromUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    toUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    text: {
        type: String,
        required: true,
        trim: true,
        maxlength: 2000
    }
},
    {
        timestamps: true
    });

// a conversation is queried in both directions, newest first
messageSchema.index({ fromUserId: 1, toUserId: 1, _id: -1 })
messageSchema.index({ toUserId: 1, fromUserId: 1, _id: -1 })

module.exports = mongoose.model("Message", messageSchema);
