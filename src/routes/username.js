const express = require("express")
const usernameRouter = express.Router()
const User = require("../models/user")
const { usernameLimiter } = require("../middlewares/rateLimit")
const { USERNAME_TAKEN_MESSAGE, normalizeUsername, getUsernameError } = require("../utils/username")

// public, so that the signup form can check while the user types
usernameRouter.get("/username/available", usernameLimiter, async (req, res) => {
    try {
        const username = normalizeUsername(req.query.username)
        let error = getUsernameError(username)
        if (!error && await User.exists({ username })) {
            error = USERNAME_TAKEN_MESSAGE
        }
        res.json({ available: !error, message: error || "This username is available" })
    } catch (err) {
        console.error("Username check failed: " + err.message)
        res.status(500).json({ message: "Please try again later" })
    }
})

module.exports = usernameRouter
