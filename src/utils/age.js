// DevMeet is for adults only. Ages are declared by the users themselves
const MIN_AGE = 18
const MAX_AGE = 100

const UNDER_AGE_MESSAGE = "You must be 18 or older to use DevMeet"
const INVALID_AGE_MESSAGE = "Enter your age as a whole number up to 100"
const AGE_REQUIRED = { message: "Add your age to continue", code: "AGE_REQUIRED" }
const UNDER_AGE = { message: UNDER_AGE_MESSAGE, code: "UNDER_AGE" }

// user filters: known adults, anyone not known to be a minor (so also without an age), and minors
const ADULT_FILTER = { age: { $gte: MIN_AGE } }
const NOT_MINOR_FILTER = { age: { $not: { $lt: MIN_AGE } } }
const MINOR_FILTER = { age: { $lt: MIN_AGE } }

const isAdult = (age) => typeof age === "number" && age >= MIN_AGE
const isMinor = (age) => typeof age === "number" && age < MIN_AGE

// why an age the client sent is refused, or null
const getAgeError = (age) => {
    if (!Number.isInteger(age) || age > MAX_AGE) {
        return INVALID_AGE_MESSAGE
    }
    return age < MIN_AGE ? UNDER_AGE_MESSAGE : null
}

// why a user with this stored age is kept out, or null
const getAgeRefusal = (age) => {
    if (isAdult(age)) {
        return null
    }
    return isMinor(age) ? UNDER_AGE : AGE_REQUIRED
}

module.exports = {
    MIN_AGE, MAX_AGE, UNDER_AGE, ADULT_FILTER, NOT_MINOR_FILTER, MINOR_FILTER,
    isAdult, isMinor, getAgeError, getAgeRefusal
}
