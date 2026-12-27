const express = require("express")
const photoRouter = express.Router()
const { UserAuth } = require("../middlewares/auth")
const { photoLimiter } = require("../middlewares/rateLimit")
const User = require("../models/user")
const Photo = require("../models/photo")
const { VISIBLE_FILTER } = require("../utils/visibility")
const {
    MAX_UPLOAD_BYTES, processPhoto, createPhotoUrl, withPhotoLock, savePhoto, deletePhoto
} = require("../utils/photo")

const UPLOAD_TYPES = ["image/jpeg", "image/png", "image/webp"]

const fail = (res, status, code, message) => res.status(status).json({ message, code })
const unsupportedType = (res) => fail(res, 415, "UNSUPPORTED_TYPE", "Use a JPEG, PNG or WebP image")
const tooLarge = (res) => fail(res, 413, "TOO_LARGE", "The photo must be at most 5 MB")
const invalidImage = (res) => fail(res, 400, "INVALID_IMAGE", "This file isn't a usable image")
const serverError = (res) => fail(res, 500, "SERVER_ERROR", "Please try again later")

const handle = (handler) => async (req, res) => {
    try {
        await handler(req, res)
    } catch (err) {
        // the name only: errors can quote personal data
        console.error("Photo request failed: " + err.name)
        serverError(res)
    }
}

// parsed by hand: req.is() answers nothing for a request without a body
const requireImageType = (req, res, next) => {
    const type = (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase()
    if (!UPLOAD_TYPES.includes(type)) {
        return unsupportedType(res)
    }
    next()
}

// the type is checked already. Compressed bodies are not taken
const parseImage = express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES, inflate: false })

const readImage = (req, res, next) => parseImage(req, res, (err) => {
    if (!err) {
        return next()
    }
    if (err.type === "entity.too.large") {
        return tooLarge(res)
    }
    if (err.type === "encoding.unsupported") {
        return unsupportedType(res)
    }
    // an aborted or cut off request among them
    if (err.status < 500) {
        return invalidImage(res)
    }
    console.error("Photo upload failed: " + err.name)
    serverError(res)
})

// the login comes first, so that an anonymous request is never buffered
photoRouter.put("/profile/photo", UserAuth, photoLimiter, requireImageType, readImage, handle(async (req, res) => {
    if (!req.body?.length) {
        return invalidImage(res)
    }
    let data
    try {
        data = await processPhoto(req.body)
    } catch {
        return invalidImage(res)
    }
    const { _id, sessionVersion } = req.user
    await withPhotoLock(_id, async () => {
        // the account can have changed hands while the upload ran (Google takeover)
        // null also matches a missing field
        if (!(await User.exists({ _id, sessionVersion: sessionVersion ?? null }))) {
            return res.status(401).send("Error : invalid token")
        }
        await savePhoto(_id, data)
        const user = await User.findByIdAndUpdate(
            _id, { $set: { photoUrl: createPhotoUrl(_id) } }, { returnDocument: "after" }
        )
        res.json({ message: "Photo saved", user })
    })
}))

photoRouter.delete("/profile/photo", UserAuth, handle(async (req, res) => {
    const { _id } = req.user
    const user = await withPhotoLock(_id, async () => {
        // the link first, so that a failure leaves none that is dead
        const updated = await User.findByIdAndUpdate(_id, { $unset: { photoUrl: 1 } }, { returnDocument: "after" })
        await deletePhoto(_id)
        return updated
    })
    res.json({ message: "Photo removed", user })
}))

const photoNotFound = (res) => res.status(404).json({ message: "Photo not found" })

// public, as an <img> sends no login
photoRouter.get("/photos/:userId", handle(async (req, res) => {
    const { userId } = req.params
    if (!/^[0-9a-f]{24}$/i.test(userId)) {
        return photoNotFound(res)
    }
    const [photo, visible] = await Promise.all([
        Photo.findOne({ userId }).select("data").lean(),
        User.exists({ _id: userId, ...VISIBLE_FILTER })
    ])
    if (!photo || !visible) {
        return photoNotFound(res)
    }
    res.set({
        "Content-Type": "image/jpeg",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
        // the frontend is on another origin
        "Cross-Origin-Resource-Policy": "cross-origin",
        "Cache-Control": "public, max-age=86400"
    })
    // a lean read gives MongoDB's Binary, which holds the bytes in .buffer
    res.send(photo.data.buffer)
}))

module.exports = photoRouter
