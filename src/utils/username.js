const crypto = require("crypto")

const USERNAME_RULE = "Username must be 3-20 characters: letters, numbers or _, starting with a letter"
const USERNAME_TAKEN_MESSAGE = "This username is already taken"
const USERNAME_PATTERN = /^[a-z][a-z0-9_]{2,19}$/
const RESERVED = ["admin", "root", "support", "devmeet", "api", "null", "undefined", "me"]

// usernames are stored like this, so they are unique regardless of case
const normalizeUsername = (value) => typeof value === "string" ? value.trim().toLowerCase() : ""

// why the value can't be used, or null. Says nothing about other users
const getUsernameError = (value) => {
    const username = normalizeUsername(value)
    if (RESERVED.includes(username)) {
        return USERNAME_TAKEN_MESSAGE
    }
    return USERNAME_PATTERN.test(username) ? null : USERNAME_RULE
}

// a unique index violation on the username, rather than on the inbox or Google id
const isUsernameClash = (err) => err.code === 11000 && Boolean(err.keyPattern?.username)

// the ASCII letters and digits of a name, plus random digits
const generateUsername = (name) => {
    const base = String(name)
        // splits accented letters, so that the letter itself is kept
        .normalize("NFKD")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .replace(/^[0-9]+/, "")
        .slice(0, 14) || "dev"

    return base + crypto.randomInt(100000, 1000000)
}

module.exports = {
    USERNAME_RULE,
    USERNAME_TAKEN_MESSAGE,
    normalizeUsername,
    getUsernameError,
    isUsernameClash,
    generateUsername
}
