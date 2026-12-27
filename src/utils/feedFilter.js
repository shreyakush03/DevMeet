const { MIN_AGE, MAX_AGE } = require("./age")

const GENDERS = ["male", "female", "others"]
const PARAMS = ["q", "skills", "gender", "minAge", "maxAge"]
const MAX_QUERY_LENGTH = 50
const MAX_SKILLS = 10
const MAX_SKILL_LENGTH = 50

// user input is only ever matched literally
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// the parameter as a string, "" when not given
const getParam = (query, name) => {
    const value = query[name] ?? ""
    if (Array.isArray(value)) {
        throw new Error(name + " can only be given once")
    }
    // MongoDB patterns can't contain a null byte
    if (typeof value !== "string" || value.includes("\0")) {
        throw new Error(name + " is not valid")
    }
    return value
}

// every word must start a word of the name, or the username
const getSearchFilters = (query) => {
    const search = getParam(query, "q").trim()
    if (search.length > MAX_QUERY_LENGTH) {
        throw new Error("q can be at most " + MAX_QUERY_LENGTH + " characters")
    }

    return search.split(/\s+/)
        .map((word) => escapeRegex(word.replace(/^@/, "")))
        .filter(Boolean)
        .map((word) => {
            const inName = new RegExp("(?:^|[\\s-])" + word, "i")
            const username = new RegExp("^" + word, "i")
            return { $or: [{ firstName: inName }, { lastName: inName }, { username }] }
        })
}

// users with any of the skills
const getSkillFilters = (query) => {
    const skills = getParam(query, "skills").split(",").map((skill) => skill.trim()).filter(Boolean)
    if (skills.length > MAX_SKILLS) {
        throw new Error("skills can list at most " + MAX_SKILLS + " names")
    }
    if (skills.some((skill) => skill.length > MAX_SKILL_LENGTH)) {
        throw new Error("Each of the skills can be at most " + MAX_SKILL_LENGTH + " characters")
    }

    if (!skills.length) {
        return []
    }
    return [{ skills: { $in: skills.map((skill) => new RegExp("^" + escapeRegex(skill) + "$", "i")) } }]
}

const getGenderFilters = (query) => {
    const gender = getParam(query, "gender")
    if (!gender) {
        return []
    }
    if (!GENDERS.includes(gender)) {
        throw new Error("gender must be one of " + GENDERS.join(", "))
    }
    return [{ gender }]
}

const getAge = (query, name) => {
    const value = getParam(query, name)
    if (!value) {
        return undefined
    }
    const age = Number(value)
    if (!/^\d+$/.test(value) || age < MIN_AGE || age > MAX_AGE) {
        throw new Error(name + " must be a whole number from " + MIN_AGE + " to " + MAX_AGE)
    }
    return age
}

// users without an age are left out once either limit is given
const getAgeFilters = (query) => {
    const min = getAge(query, "minAge")
    const max = getAge(query, "maxAge")
    if (min > max) {
        throw new Error("minAge can't be more than maxAge")
    }

    const age = {}
    if (min !== undefined) {
        age.$gte = min
    }
    if (max !== undefined) {
        age.$lte = max
    }
    return Object.keys(age).length ? [{ age }] : []
}

// the conditions of GET /feed's search and filters, all of which must hold.
// Throws with the message to answer when a parameter is invalid
const getFeedFilters = (query) => {
    // the query parser keeps q[$ne] and skills[] as names of their own
    for (const key of Object.keys(query)) {
        const [name, ...brackets] = key.split("[")
        if (brackets.length && PARAMS.includes(name)) {
            throw new Error(name + " is not valid")
        }
    }

    return [
        ...getSearchFilters(query),
        ...getSkillFilters(query),
        ...getGenderFilters(query),
        ...getAgeFilters(query)
    ]
}

module.exports = { getFeedFilters, escapeRegex }
