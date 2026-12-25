const { ADULT_FILTER, NOT_MINOR_FILTER, MINOR_FILTER, isAdult } = require("./age")

// Suspended users are hidden from everyone wherever users under 18 are, so whatever shows
// or reaches another user asks here

const ACCOUNT_SUSPENDED = { message: "This account has been suspended", code: "ACCOUNT_SUSPENDED" }

// null also matches a missing field
const NOT_SUSPENDED_FILTER = { suspendedAt: null }

// user filters. Feeds and new requests want a known adult, while existing ties also keep
// those who merely lack an age
const VISIBLE_ADULT_FILTER = { ...ADULT_FILTER, ...NOT_SUSPENDED_FILTER }
const VISIBLE_FILTER = { ...NOT_MINOR_FILTER, ...NOT_SUSPENDED_FILTER }
// the opposite of VISIBLE_FILTER. It is an $or, so don't spread it beside another one
const HIDDEN_FILTER = { $or: [MINOR_FILTER, { suspendedAt: { $ne: null } }] }

const isVisibleAdult = (user) => isAdult(user.age) && !user.suspendedAt

module.exports = {
    ACCOUNT_SUSPENDED, NOT_SUSPENDED_FILTER, VISIBLE_ADULT_FILTER, VISIBLE_FILTER, HIDDEN_FILTER,
    isVisibleAdult
}
