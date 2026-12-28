const express = require("express")
const requestRouter = express.Router()
const User = require("../models/user")
const { UserAuth } = require("../middlewares/auth")
const ConnectionRequest = require("../models/connectionRequest")
const { isVerificationRequired } = require("../utils/verification")
const { HIDDEN_FILTER, isVisibleAdult } = require("../utils/visibility")
const { isBlocked } = require("../utils/block")
const { isObjectId } = require("../utils/connection")

const UNDO_WINDOW_MS = 5 * 60 * 1000

requestRouter.post("/request/send/:status/:toUserId",
    UserAuth,
    async (req, res) => {

        try {
            const loggedIn = req.user;
            const fromUserId = req.user._id;  //loggedIn user who is sending the request
            const toUserId = req.params.toUserId;
            const status = req.params.status;

            const AllowedStatus = ["ignored", "interested"];
            if (!AllowedStatus.includes(status)) {
                return res.status(400).send("Invalid status type " + status)
            }
            const toUser = await User.findById(toUserId)
            // unverified or suspended users, those without an adult age and those across a block
            // are treated like nonexistent ones
            if (!toUser || !isVisibleAdult(toUser) || (isVerificationRequired() && toUser.emailVerified === false)
                || await isBlocked(fromUserId, toUser._id)) {
                return res.status(404).json({
                    message: "User does not exists"
                })
            }
            const existingConnectionRequest = await ConnectionRequest.findOne({
                $or: [
                    { fromUserId, toUserId },
                    { fromUserId: toUserId, toUserId: fromUserId }
                ]
            })
            if (existingConnectionRequest) {
                return res
                    .status(400)
                    .json({
                        message: "Connection request already exists"
                    })
            }

            //    creating new instance of the connectionrequestmodel
            const connectionRequests = new ConnectionRequest({
                fromUserId,
                toUserId,
                status
            })

            const data = await connectionRequests.save(); //save it into db;
            res.json({
                message: loggedIn.firstName + " is " + status + " in " + toUser.firstName,
                data
            }
            )
        }
        catch (err) {
            res.status(400).send("Error: " + err.message)
        }

    });

// takes back my own recent swipe. Only a swipe creates a pending row, and reviewing or unmatching
// changes its status, so this can't reach anything else. One step, so a review can't slip in between
requestRouter.post("/request/undo", UserAuth, async (req, res) => {
    try {
        const { userId } = req.body || {}
        if (!isObjectId(userId)) {
            return res.status(400).json({ message: "Invalid userId" })
        }
        const { deletedCount } = await ConnectionRequest.deleteOne({
            fromUserId: req.user._id,
            toUserId: userId,
            status: { $in: ["ignored", "interested"] },
            createdAt: { $gte: new Date(Date.now() - UNDO_WINDOW_MS) }
        })
        if (!deletedCount) {
            return res.status(404).json({ message: "Nothing to undo" })
        }
        res.json({ message: "Swipe undone" })
    } catch (err) {
        res.status(400).send("Error: " + err.message)
    }
})

requestRouter.post("/request/review/:status/:requestId",
    UserAuth,
    async (req, res) => {
        try {
            const loggedIn = req.user;
            const { status, requestId } = req.params;


            const AllowedStatus = ["accepted", "rejected"]
            if (!AllowedStatus.includes(status)) {
                return res.status(400).json({
                    message: "Status not specified"
                })
            }

            const connectionRequest = await ConnectionRequest.findOne({
                _id: requestId,
                toUserId: loggedIn._id,
                status: "interested"
            })

            // a request from a minor, a suspended user or across a block is hidden, so it can't be answered either
            const hidden = connectionRequest && (
                await User.exists({ _id: connectionRequest.fromUserId, ...HIDDEN_FILTER })
                || await isBlocked(loggedIn._id, connectionRequest.fromUserId))
            if (!connectionRequest || hidden) {
                return res
                    .status(404)
                    .json({
                        message: "connection request not found"
                    })
            }

            // changing the status to accepted
            connectionRequest.status = status

            const data = await connectionRequest.save()
            res.json({
                message:"Connection request " + status,
                data
            })


        }
        catch (err) {
            res.status(400).send("Error: " + err.message)
        }
    }
)

module.exports = requestRouter;