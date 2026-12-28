const express = require("express")
const { UserAuthAnyAge } = require("../middlewares/auth");
const User = require("../models/user")
const bcrypt = require("bcrypt")
const { ValidateEditProfileData } = require("../utils/validation")
const { USERNAME_TAKEN_MESSAGE, getUsernameError, isUsernameClash } = require("../utils/username")
const { withSprintRecords } = require("../utils/sprintRecord")
const { passwordLimiter } = require("../middlewares/rateLimit")
const { getCookieOptions } = require("../utils/cookie")
const { WEAK_PASSWORD, isAcceptablePassword, RESET_FIELDS } = require("../utils/password")
const { UNDER_AGE, isMinor, getAgeError } = require("../utils/age")
const { isAllowedPhotoUrl, withPhotoLock, deletePhoto } = require("../utils/photo")
const { endSessions } = require("../realtime")
const profileRouter = express.Router();


profileRouter.get("/profile/view", UserAuthAnyAge, async (req, res) => {
    try {
        const [user] = await withSprintRecords([req.user]);
        res.send(user)
    } catch (err) {
        res.status(400).send("Error : " + err.message)
    }
})

profileRouter.patch("/profile/edit", UserAuthAnyAge, async (req, res) => {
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

        // only a new value counts, so a form that sends the stored age back still saves
        if ("age" in req.body && req.body.age !== loggedInUser.age) {
            // else a minor could simply raise it
            if (isMinor(loggedInUser.age)) {
                return res.status(403).json(UNDER_AGE)
            }
            // also stops the age from being removed
            const ageError = getAgeError(req.body.age)
            if (ageError) {
                throw new Error(ageError)
            }
        }

        if ("photoUrl" in req.body && !isAllowedPhotoUrl(req.body.photoUrl, loggedInUser.photoUrl)) {
            throw new Error("Enter a full http:// or https:// photo address")
        }

        Object.keys(req.body).forEach((key) => (loggedInUser[key] = req.body[key]))

        if (loggedInUser.isModified("photoUrl")) {
            await withPhotoLock(loggedInUser._id, async () => {
                await loggedInUser.save()
                // an uploaded photo that nothing points at any more
                await deletePhoto(loggedInUser._id)
            })
        } else {
            await loggedInUser.save()
        }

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

// never 401: the frontend takes that as the end of the session
const passwordError = (res, code, message) => res.status(400).json({ message, code })

const wrongCurrentPassword = (res) => passwordError(res, "CURRENT_PASSWORD_WRONG", "Current password is wrong")

profileRouter.patch("/profile/password", UserAuthAnyAge, passwordLimiter, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body || {};
        if (!isAcceptablePassword(newPassword)) {
            return res.status(400).json(WEAK_PASSWORD)
        }
        const user = req.user
        // Google users set their first password without a current one
        if (user.password) {
            if (typeof currentPassword !== "string" || !(await user.validatePassword(currentPassword))) {
                // counts towards the limit
                res.locals.wrongPassword = true
                return wrongCurrentPassword(res)
            }
            if (await user.validatePassword(newPassword)) {
                return passwordError(res, "SAME_PASSWORD", "The new password must differ from the current one")
            }
        }

        // only if the password is still the one checked above (null: still none).
        // Raising sessionVersion ends every session issued so far, and a mailed reset link dies
        const updated = await User.findOneAndUpdate(
            { _id: user._id, password: user.password || null },
            {
                $set: { password: await bcrypt.hash(newPassword, 10) },
                $inc: { sessionVersion: 1 },
                $unset: RESET_FIELDS
            },
            { returnDocument: "after" }
        )
        if (!updated) {
            return wrongCurrentPassword(res)
        }
        endSessions(updated._id)
        // keeps this session logged in
        res.cookie("token", await updated.getJWT(), getCookieOptions())
        res.json({ message: "Password changed", user: updated })
    } catch (err) {
        // the name only: errors can quote personal data
        console.error("Password change failed: " + err.name)
        res.status(500).json({ message: "Please try again later", code: "SERVER_ERROR" })
    }
})


module.exports = profileRouter;