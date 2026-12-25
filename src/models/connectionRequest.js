
const mongoose = require("mongoose")

const connectionRequestSchema = new mongoose.Schema({
    fromUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref:"User",  //linking user table
        required: true
    },
    toUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref:"User",
        required: true
    },
    status: {
        type: String,
        enum: {
            values: ["ignored", "interested", "accepted", "rejected"],
            message: `{VALUE} is incorrect status type`
        }
    }
},
    {
        timestamps: true
    });


connectionRequestSchema.index({ fromUserId: 1, toUserId: 1 })
// requests waiting for a user, which notifications ask for often
connectionRequestSchema.index({ toUserId: 1, status: 1, _id: -1 })

connectionRequestSchema.pre("save", function () {
    const connectionRequest = this;
    if (connectionRequest.fromUserId.equals(connectionRequest.toUserId)) {
        throw new Error("Sending coonection request to yourself is not valid")
    }
})


// creating a model
const connectionRequestModel = new mongoose.model("ConnectionRequest", connectionRequestSchema)

module.exports = connectionRequestModel;