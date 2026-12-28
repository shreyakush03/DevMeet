const express = require("express")
const googleRouter = express.Router()
const validator = require("validator")
const User = require("../models/user")
const { googleLimiter } = require("../middlewares/rateLimit")
const { verifyGoogleToken } = require("../utils/googleToken")
const { getCookieOptions } = require("../utils/cookie")
const { getSameInboxFilter } = require("../utils/emailKey")
const { generateUsername, isUsernameClash } = require("../utils/username")
const { RESET_FIELDS } = require("../utils/password")
const { withPhotoLock, deletePhoto } = require("../utils/photo")
const { ACCOUNT_SUSPENDED, NOT_SUSPENDED_FILTER } = require("../utils/visibility")
const { endSessions } = require("../realtime")

// only for these, or a Workspace domain (hd claim), is Google the owner of the inbox
const GOOGLE_DOMAINS = ["gmail.com", "googlemail.com"]

const NOT_AUTHORITATIVE = {
    status: 403,
    message: "Google can't confirm that you own this email address. Please sign up with email and password"
}
const CONFLICT = {
    status: 409,
    message: "This email can't be linked to your Google account. Please log in with email and password"
}
const SUSPENDED = { status: 403, ...ACCOUNT_SUSPENDED }

const text = (value) => typeof value === "string" ? value.trim() : ""

const isAuthoritative = ({ email, hd }) =>
    GOOGLE_DOMAINS.includes(email.slice(email.lastIndexOf("@") + 1).toLowerCase()) || text(hd) !== ""

// names and photo of the Google profile, as stored on a user
const getProfile = ({ email, name, given_name, family_name, picture }) => {
    const firstName = text(given_name) || text(name) || email.split("@")[0]
    return {
        // cut to the schema's limit, without leaving half of a surrogate pair
        firstName: firstName.slice(0, 30).replace(/[\uD800-\uDBFF]$/, "").trim(),
        lastName: text(family_name) || undefined,
        photoUrl: text(picture).startsWith("https://") ? text(picture) : undefined
    }
}

const USERNAME_ATTEMPTS = 5

// from the Google name only, never from the email address
const getUsernameSource = ({ name, given_name, family_name }) => {
    const source = text(given_name) + text(family_name) || text(name)
    return source.includes("@") ? "" : source
}

// Runs the write with new usernames until one is free. Only username clashes are
// retried; other errors, including other unique indexes, reach the caller
const withNewUsername = async (claims, write) => {
    for (let attempt = 0; attempt < USERNAME_ATTEMPTS; attempt++) {
        try {
            return await write(generateUsername(getUsernameSource(claims)))
        } catch (err) {
            if (!isUsernameClash(err)) {
                throw err
            }
        }
    }
    // not a duplicate key error, which would be taken for an account conflict
    throw new Error("No free username found")
}

// updates the account, giving it a username if it has none
const updateAccount = (user, claims, filter, update) => {
    const options = { returnDocument: "after" }
    if (user.username) {
        return User.findOneAndUpdate(filter, update, options)
    }
    return withNewUsername(claims, (username) => User.findOneAndUpdate(
        // null also matches a missing field
        { ...filter, username: null },
        { ...update, $set: { ...update.$set, username } },
        options
    ))
}

// The account never proved ownership of the inbox, so whoever set its password
// loses it, and their sessions and reset link end. The conditions are repeated, so null is returned if it changed meanwhile
const takeOver = (user, claims) => {
    const set = { googleId: claims.sub, emailVerified: true }
    const unset = { ...RESET_FIELDS, password: 1, verifyTokenHash: 1, verifyTokenExpires: 1, verifyEmailSentAt: 1 }
    for (const [field, value] of Object.entries(getProfile(claims))) {
        if (value === undefined) {
            unset[field] = 1
        } else {
            set[field] = value
        }
    }
    const filter = { _id: user._id, emailVerified: false, googleId: { $exists: false }, ...NOT_SUSPENDED_FILTER }
    return withPhotoLock(user._id, async () => {
        const taken = await updateAccount(user, claims, filter, { $set: set, $unset: unset, $inc: { sessionVersion: 1 } })
        if (taken) {
            endSessions(user._id)
            // the previous holder's upload goes with their access
            await deletePhoto(user._id)
        }
        return taken
    })
}

// keeps password and profile. null is returned if the account changed meanwhile
const link = (user, claims) => {
    const filter = { _id: user._id, emailVerified: { $ne: false }, googleId: { $exists: false }, ...NOT_SUSPENDED_FILTER }
    const set = { googleId: claims.sub, emailVerified: true }
    const { photoUrl } = getProfile(claims)
    if (photoUrl && !user.photoUrl) {
        filter.photoUrl = { $in: [null, ""] }
        set.photoUrl = photoUrl
    }
    return updateAccount(user, claims, filter, { $set: set })
}

// the user to log in, or why there is none. null when a concurrent change got in the way
const resolveAccount = async (claims) => {
    const known = await User.findOne({ googleId: claims.sub })
    if (known) {
        return known.suspendedAt ? SUSPENDED : { user: known }
    }
    if (!isAuthoritative(claims)) {
        return NOT_AUTHORITATIVE
    }

    const matches = await User.find(getSameInboxFilter(claims.email)).limit(2)
    if (matches.length > 1) {
        return CONFLICT
    }

    const [match] = matches
    // before anything that would link, take over or change it
    if (match?.suspendedAt) {
        return SUSPENDED
    }
    let user
    if (!match) {
        user = await withNewUsername(claims, (username) => User.create({
            ...getProfile(claims),
            username,
            emailId: claims.email,
            emailVerified: true,
            googleId: claims.sub
        }))
    } else if (match.googleId) {
        // the same id: a concurrent login created or linked it just now
        return match.googleId === claims.sub ? { user: match } : CONFLICT
    } else if (match.emailVerified === false) {
        user = await takeOver(match, claims)
    } else {
        user = await link(match, claims)
    }
    return user && { user }
}

const findOrCreateUser = async (claims) => {
    // a second attempt sees what the concurrent request has done
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const result = await resolveAccount(claims)
            if (result) {
                return result
            }
        } catch (err) {
            // unique index violation
            if (err.code !== 11000) {
                throw err
            }
        }
    }
    return CONFLICT
}

googleRouter.post("/auth/google", googleLimiter, async (req, res) => {
    try {
        const clientId = process.env.GOOGLE_CLIENT_ID
        // also guards verification: without an audience any app's token would pass
        if (!clientId) {
            return res.status(503).json({ message: "Google login is not configured" })
        }
        const { credential } = req.body || {}
        if (typeof credential !== "string" || !credential) {
            return res.status(400).json({ message: "credential is required" })
        }

        let claims
        try {
            claims = await verifyGoogleToken(credential, clientId)
        } catch (err) {
            // fixed text only: the error message can contain the token and personal data
            if (err.message.startsWith("Failed to retrieve verification certificates")) {
                console.error("Google login failed: could not retrieve Google's certificates")
            }
        }
        const { sub, email, email_verified } = claims || {}
        if (!text(sub) || typeof email !== "string" || !validator.isEmail(email) || email_verified !== true) {
            return res.status(401).json({ message: "Google login failed" })
        }

        const { user, status, ...refusal } = await findOrCreateUser(claims)
        if (!user) {
            return res.status(status).json(refusal)
        }
        res.cookie("token", await user.getJWT(), getCookieOptions())
        res.send(user)
    } catch (err) {
        // the name only: database errors can quote the email address
        console.error("Google login failed: " + err.name)
        res.status(500).json({ message: "Please try again later" })
    }
})

module.exports = googleRouter
