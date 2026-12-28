const { rateLimit, MemoryStore } = require("express-rate-limit")

const DEFAULT_SIGNUP_LIMIT = 5
// outside production, so that dummy accounts can be signed up by hand
const DEVELOPMENT_SIGNUP_LIMIT = 100

const getSignupLimit = () => {
    const limit = Number(process.env.SIGNUP_LIMIT)
    if (Number.isInteger(limit) && limit > 0) {
        return limit
    }
    return process.env.NODE_ENV === "production" ? DEFAULT_SIGNUP_LIMIT : DEVELOPMENT_SIGNUP_LIMIT
}

// counts live in memory: reset on restart and not shared between instances
const signupStore = new MemoryStore()

const countSignups = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: getSignupLimit,
    store: signupStore,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).type("text").send("ERROR : Too many accounts created. Please try again later")
    }
})

// Every request is counted up front, so concurrent ones can't exceed the limit,
// and an error response gives its slot back. The library's skipFailedRequests is
// not used: it also refunds a client that disconnects while its account is still
// being created, which would get around the limit.
const refundFailed = (req, res, next) => {
    res.once("finish", () => {
        if (res.statusCode >= 400 && req.rateLimit) {
            signupStore.decrement(req.rateLimit.key)
        }
    })
    next()
}

const signupLimiter = [refundFailed, countSignups]

const resendStore = new MemoryStore()

// every request counts: they all get the same answer, whether mail is sent or not
const resendLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    store: resendStore,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).type("text").send("ERROR : Too many requests. Please try again later")
    }
})

const googleStore = new MemoryStore()

const googleLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    store: googleStore,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).type("text").send("ERROR : Too many requests. Please try again later")
    }
})

const usernameStore = new MemoryStore()

const usernameLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    store: usernameStore,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).type("text").send("ERROR : Too many requests. Please try again later")
    }
})

const sprintStore = new MemoryStore()

// by user rather than address, so it must come after UserAuth
const sprintLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 30,
    store: sprintStore,
    keyGenerator: (req) => String(req.user._id),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({ message: "Too many invitations. Please try again later" })
    }
})

const sprintChangeStore = new MemoryStore()

// by user, so it must come after UserAuth
const sprintChangeLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 60,
    store: sprintChangeStore,
    keyGenerator: (req) => String(req.user._id),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({ message: "Too many changes. Please try again later" })
    }
})

const passwordStore = new MemoryStore()

// by user, so it must come after UserAuth
const countPasswordAttempts = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    store: passwordStore,
    keyGenerator: (req) => String(req.user._id),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({ message: "Too many attempts. Please try again later", code: "TOO_MANY_ATTEMPTS" })
    }
})

// counted up front like signups, so concurrent guesses can't exceed the limit.
// Everything but a wrong current password, which the route marks, gives its slot back
const refundUnlessWrongPassword = (req, res, next) => {
    res.once("finish", () => {
        if (!res.locals.wrongPassword && req.rateLimit) {
            passwordStore.decrement(req.rateLimit.key)
        }
    })
    next()
}

const passwordLimiter = [refundUnlessWrongPassword, countPasswordAttempts]

const tooManyRequests = (req, res) => {
    res.status(429).json({ message: "Too many requests. Please try again later", code: "TOO_MANY_REQUESTS" })
}

const forgotStore = new MemoryStore()

// every request counts: they all get the same answer, whether mail is sent or not
const forgotLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    store: forgotStore,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: tooManyRequests
})

const resetStore = new MemoryStore()

const resetLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    store: resetStore,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: tooManyRequests
})

const reportStore = new MemoryStore()

// by user, so it must come after UserAuth
const reportLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    store: reportStore,
    keyGenerator: (req) => String(req.user._id),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({ message: "Too many reports. Please try again later" })
    }
})

const photoStore = new MemoryStore()

// by user, so it must come after UserAuth
const photoLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    store: photoStore,
    keyGenerator: (req) => String(req.user._id),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({ message: "Too many uploads. Please try again later", code: "TOO_MANY_REQUESTS" })
    }
})

module.exports = {
    signupLimiter, signupStore,
    resendLimiter, resendStore,
    googleLimiter, googleStore,
    usernameLimiter, usernameStore,
    sprintLimiter, sprintStore,
    sprintChangeLimiter, sprintChangeStore,
    passwordLimiter, passwordStore,
    forgotLimiter, forgotStore,
    resetLimiter, resetStore,
    reportLimiter, reportStore,
    photoLimiter, photoStore
}
