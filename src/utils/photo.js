const crypto = require("node:crypto")
const sharp = require("sharp")
const Photo = require("../models/photo")

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024
// stops a small file that decodes into a huge picture
const MAX_PIXELS = 50 * 1000 * 1000
const MAX_SIDE = 640
const ACCEPTED_FORMATS = ["jpeg", "png", "webp"]
const MAX_URL_LENGTH = 2000

// the stored JPEG made from an upload. Throws for anything that isn't a usable picture
const processPhoto = async (input) => {
    // by default only the first frame is read, and a damaged file fails
    const image = sharp(input, { limitInputPixels: MAX_PIXELS })
    // of the decoded file, whatever the request called it
    const { format } = await image.metadata()
    if (!ACCEPTED_FORMATS.includes(format)) {
        throw new Error("Unsupported image format")
    }
    // no metadata is written unless asked for, so GPS and the rest are gone
    return image
        .autoOrient()
        .resize(MAX_SIDE, MAX_SIDE, { fit: "cover", withoutEnlargement: true })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: 80 })
        .toBuffer()
}

// relative, the frontend puts the API's address in front. A new v gets past browser caches
const createPhotoUrl = (userId) => `/photos/${userId}?v=${crypto.randomBytes(8).toString("hex")}`

const isWebAddress = (value) => typeof value === "string" && value.length <= MAX_URL_LENGTH &&
    /^https?:\/\/[^\s]+$/i.test(value) && URL.canParse(value)

// a typed address must be a full one, so nobody can point at another user's /photos path
const isAllowedPhotoUrl = (value, stored) => value === "" || value === stored || isWebAddress(value)

const queues = new Map()

// One change to a user's photo at a time, so that the stored picture and photoUrl stay in
// step. In memory, so only within this instance
const withPhotoLock = async (userId, task) => {
    const key = String(userId)
    const run = (queues.get(key) || Promise.resolve()).then(task)
    const settled = run.catch(() => {})
    queues.set(key, settled)
    try {
        return await run
    } finally {
        if (queues.get(key) === settled) {
            queues.delete(key)
        }
    }
}

const savePhoto = (userId, data) => Photo.updateOne({ userId }, { $set: { data } }, { upsert: true })

const deletePhoto = (userId) => Photo.deleteOne({ userId })

module.exports = {
    MAX_UPLOAD_BYTES, processPhoto, createPhotoUrl, isAllowedPhotoUrl, withPhotoLock, savePhoto, deletePhoto
}
