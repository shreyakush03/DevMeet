const express = require("express")
const { UserAuth } = require("../middlewares/auth");
const User = require("../models/user")
const bcrypt = require("bcrypt")
const validator = require("validator")
const { ValidateEditProfileData } = require("../utils/validation")
const { USERNAME_TAKEN_MESSAGE, getUsernameError, isUsernameClash } = require("../utils/username")
const { withSprintRecords } = require("../utils/sprintRecord")
const profileRouter = express.Router();


profileRouter.get("/profile/view", UserAuth, async (req, res) => {
    try {
        const [user] = await withSprintRecords([req.user]);
        res.send(user)
    } catch (err) {
        res.status(400).send("Error : " + err.message)
    }
})

profileRouter.patch("/profile/edit", UserAuth, async (req, res) => {
    try {
        if (!ValidateEditProfileData(req)) {
            throw new Error("Invalid edit requests")
        }
        const loggedInUser = req.user;

        // also stops a username from being cleared
        if ("username" in req.body) {
            const usernameError = getUsernameError(req.body.username)
            if (usernameError) {
                throw new Error(usernameError)
            }
        }

        Object.keys(req.body).forEach((key) => (loggedInUser[key] = req.body[key]))

        await loggedInUser.save()

        const [info] = await withSprintRecords([loggedInUser])
        res.json({
            message: `${loggedInUser.firstName}, Your profile was updated successfully `,
            info
        })


    } catch (err) {
        if (isUsernameClash(err)) {
            return res.status(400).send("Error : " + USERNAME_TAKEN_MESSAGE)
        }
        if (err.code === 11000) {
            return res.status(400).send("Error : An account with this emailId already exists")
        }
        res.status(400).send("Error : " + err.message)

    }
})

profileRouter.patch("/profile/password", UserAuth, async (req, res) => {
    try {
        const { password } = req.body || {};
        if (typeof password !== "string" || !validator.isStrongPassword(password)) {
            throw new Error("Enter strong password")
        }
        const user = req.user
        user.password = await bcrypt.hash(password, 10);

        await user.save()
        res.send("New password")
    } catch (err) {
        res.status(400).send("Error : " + err.message)
    }
})


module.exports = profileRouter;