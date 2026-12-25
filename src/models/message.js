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
    },
    // true until the receiver reads it. No default: older messages lack it and count as read
    unread: Boolean
},
    {
        timestamps: true,
        // the sender must not learn whether a message was read
        toJSON: { transform: (doc, ret) => { delete ret.unread } }
    });

// a conversation is queried in both directions, newest first
messageSchema.index({ fromUserId: 1, toUserId: 1, _id: -1 })
messageSchema.index({ toUserId: 1, fromUserId: 1, _id: -1 })
// only unread messages: those for one receiver, per sender
messageSchema.index({ toUserId: 1, fromUserId: 1, _id: 1 }, { partialFilterExpression: { unread: true } })

module.exports = mongoose.model("Message", messageSchema);
