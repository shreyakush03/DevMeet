const User = require("../models/user");
const jwt = require("jsonwebtoken")
const { getAgeRefusal } = require("../utils/age")
const { ACCOUNT_SUSPENDED } = require("../utils/visibility")

// whom a login token belongs to ({ user }), or why it doesn't count ({ refusal }).
// Shared with the realtime handshake, so that both let the same people in
const readSession = async (token) => {
    if (!token) {
        return { refusal: "Please login " }
    }
    let decodeData;
    try {
        decodeData = jwt.verify(token, process.env.JWT_SECRET)
    } catch (err) {
        return { refusal: "Error : " + err.message }
    }

    const { _id } = decodeData;

    const user = await User.findById(_id)
    if (!user) {
        return { refusal: "Error : User not found" }
    }
    // before the session check, so that a client with an old cookie learns why
    if (user.suspendedAt) {
        return { refusal: ACCOUNT_SUSPENDED }
    }
    // tokens issued before the password changed no longer count
    if ((decodeData.sessionVersion || 0) !== (user.sessionVersion || 0)) {
        return { refusal: "Error : invalid token" }
    }
    return { user }
}

const authenticate = async (req, res, next) => {
    try {
        const { user, refusal } = await readSession(req.cookies.token)
        if (refusal) {
            return res.status(401).send(refusal)
        }
        req.user = user;
        next();
    }
    catch (err) {
        res.status(400).send("Error : " + err.message)
    }
}
// only adults get further
const requireAdult = (req, res, next) => {
    const refusal = getAgeRefusal(req.user.age)
    if (refusal) {
        return res.status(403).json(refusal)
    }
    next()
}

// for every route that needs a login, so that none can forget the age check
const UserAuth = [authenticate, requireAdult]

module.exports = {
    UserAuth,
    // only where users without an adult age must get in: their own profile and password
    UserAuthAnyAge: authenticate,
    readSession,
}