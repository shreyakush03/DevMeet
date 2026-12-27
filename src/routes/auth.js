const express = require("express")
const authRouter = express.Router();
const User = require("../models/user")
const {ValidateSignupData} = require("../utils/validation")
const bcrypt = require("bcrypt")
const { getCookieOptions } = require("../utils/cookie")
const { sendVerificationEmail } = require("../utils/email")
const { signupLimiter } = require("../middlewares/rateLimit")
const { getSameInboxFilter } = require("../utils/emailKey")
const { isVerificationRequired, createVerification, getExpiredSignupFilter } = require("../utils/verification")
const { USERNAME_TAKEN_MESSAGE, normalizeUsername, isUsernameClash } = require("../utils/username")
const { ACCOUNT_SUSPENDED } = require("../utils/visibility")
const { deletePhoto } = require("../utils/photo")

const DUPLICATE_USER_MESSAGE = "ERROR : An account with this emailId already exists"

authRouter.post("/signup", signupLimiter, async (req, res) => {
    try {
        //  validation of data 
        ValidateSignupData(req);

        // encrypting the passsword
        const { firstName, lastName, emailId, password, age } = req.body;
        const username = normalizeUsername(req.body.username)
        const verificationRequired = isVerificationRequired()
        const sameInbox = getSameInboxFilter(emailId)
        let hasExpiredSignup = false
        if (await User.exists(sameInbox)) {
            // only never verified signups with an expired link make way for a new one
            // While verification is off, nothing is replaced: those accounts are in use
            if (!verificationRequired ||
                await User.exists({ $and: [sameInbox, { $nor: [getExpiredSignupFilter()] }] })) {
                return res.status(400).send(DUPLICATE_USER_MESSAGE)
            }
            hasExpiredSignup = true
        }
        // checked before anything is deleted. An account about to be replaced frees its name
        const usernameOwner = { username }
        if (hasExpiredSignup) {
            usernameOwner.$nor = [{ $and: [sameInbox, getExpiredSignupFilter()] }]
        }
        if (await User.exists(usernameOwner)) {
            return res.status(400).send("ERROR : " + USERNAME_TAKEN_MESSAGE)
        }
        const passwordHash = await bcrypt.hash(password, 10);

        const { token, fields } = verificationRequired ? createVerification() : {}

        // creating a new instance of the User model
        const user = new User({
            firstName,
            lastName,
            username,
            emailId,
            age,
            password: passwordHash,
            emailVerified: false,
            ...fields,
        })
        if (hasExpiredSignup) {
            // the conditions are repeated, so an account verified or renewed meanwhile stays
            const expired = { $and: [sameInbox, getExpiredSignupFilter()] }
            for (const { _id } of await User.find(expired).select("_id").lean()) {
                const { deletedCount } = await User.deleteOne({ $and: [{ _id }, expired] })
                if (deletedCount) {
                    await deletePhoto(_id)
                }
            }
        }
        await user.save();
        if (verificationRequired) {
            // not awaited: mail must neither delay nor fail the signup
            sendVerificationEmail(user, token);
        }
        res.json({
            message: verificationRequired
                ? "Account created. Please check your email to verify your account"
                : "Account created. You can now log in",
            verificationRequired
        })
    } catch (err) {
        // unique index violation: two signups for the same username or inbox at once
        if (isUsernameClash(err)) {
            return res.status(400).send("ERROR : " + USERNAME_TAKEN_MESSAGE)
        }
        if (err.code === 11000) {
            return res.status(400).send(DUPLICATE_USER_MESSAGE)
        }
        res.status(400).send("ERROR : " + err.message)
    }
});
  
authRouter.post("/login", async (req, res) => {
    try {
        const { emailId, password } = req.body || {};
        // only plain strings, so that query operators can't be injected
        if (typeof emailId !== "string" || typeof password !== "string") {
            throw new Error("Invalid credentials")
        }
        const user = await User.findOne({ emailId: emailId.trim().toLowerCase() })

        if (!user) {
            throw new Error("Invalid credentials")
        }
        const isPasswordValid = await user.validatePassword(password)

        if (isPasswordValid) {
            // told only after the password matched, so it reveals nothing to others
            if (user.suspendedAt) {
                return res.status(403).json(ACCOUNT_SUSPENDED)
            }
            if (isVerificationRequired() && user.emailVerified === false) {
                return res.status(403).json({ message: "Please verify your email first", code: "EMAIL_NOT_VERIFIED" })
            }
            //   create a jwt token, pass the data which you want to hide along with that add a secret key
            const token = await user.getJWT();
            // Add the token to the cookie and send back the response to the user
            res.cookie("token", token, getCookieOptions())

            res.send(user)
        } else {
            throw new Error("Invalid credentials")
        }
    }
    catch (err) {
        res.status(404).send("Error : " + err.message)
    }
})

authRouter.post("/logout", async (req,res)=>{
    res.clearCookie("token", getCookieOptions());
    res.send("You have been logout successfully")
})


module.exports = authRouter;

